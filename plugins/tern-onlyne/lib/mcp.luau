--!strict
-- The gateway's 2026-07-28 HTTP binding. Reads and writes return JSON, listen returns SSE.
local M = {}
M.root = "onlyne://board"
M.topics = M.root .. "/topics"
M.inbox = M.root .. "/inbox"
M.defaultHost, M.defaultPort = "127.0.0.1", 3996
M.default = "http://" .. M.defaultHost .. ":" .. M.defaultPort .. "/mcp/chat"
M.agents = M.root .. "/agents"
M.user = "onlyne://user"
local version = "2026-07-28"
type Object = { [string]: any }
type Callback = (any?, string?) -> ()

-- Role selection never changes the network destination. Accept only a local chat URL.
function M.endpoint(raw: string): string?
    local host, port = raw:match("^%s*http://([^/]+):(%d+)/mcp/chat%s*$")
    if not host or (host ~= "localhost" and host ~= "127.0.0.1" and host ~= "[::1]") then return nil end
    local n = tonumber(port)
    if not n or n < 1 or n > 65535 then return nil end
    return "http://" .. host .. ":" .. tostring(n) .. "/mcp/chat"
end

function M.validRole(role: string): boolean
    local length = utf8.len(role)
    return length ~= nil and length > 0 and length <= 40 and role ~= "all" and not role:find("[^%w_%-\128-\255]")
end

-- Older saved panes put the role in the URL. Split it once, before restoring their drafts.
function M.restore(raw: string): (string?, string?)
    local url = M.endpoint(raw)
    if url then return url, nil end
    local base, name = raw:match("^%s*(http://[^/]+/mcp/)([^/%s%?#]+)%s*$")
    if not base or not name then return nil, nil end
    local role = name:gsub("%%(%x%x)", function(pair) return string.char(tonumber(pair, 16) :: number) end)
    if role == "gateway" or role == "user" or not M.validRole(role) then return nil, nil end
    return M.endpoint(base .. "chat"), role
end

local function personal(uri: string, role: string): string
    local encoded = role:gsub("[^%w_%-]", function(c) return string.format("%%%02X", string.byte(c)) end)
    return uri .. (if uri:find("?", 1, true) then "&" else "?") .. "role=" .. encoded
end

-- Accumulate bytes through the blank line. A read may split a UTF-8 sequence or contain several events.
function M.frames(receive: (string) -> ())
    local buffer, data = "", ""
    return function(chunk: string): boolean
        if #buffer + #data + #chunk > 1024 * 1024 then return false end
        buffer ..= chunk
        local start = 1
        while true do
            local nl = buffer:find("\n", start, true)
            if not nl then break end
            local line = buffer:sub(start, nl - 1):gsub("\r$", "")
            if line == "" then
                if data ~= "" then receive(data:sub(1, -2)) end
                data = ""
            elseif line:sub(1, 5) == "data:" then
                data ..= line:sub(6):gsub("^ ", "") .. "\n"
            end
            start = nl + 1
        end
        buffer = buffer:sub(start)
        return true
    end
end

local function decode(t: any, raw: any): Object?
    if type(raw) ~= "string" then return nil end
    local ok, val = pcall(t.json.decode, raw)
    return if ok and type(val) == "table" then val :: Object else nil
end

local function reason(status: number?): string
    if status == 401 then return "认证失败，请检查 Tern 的 Onlyne 环境变量。" end
    if status == 404 then return "未找到这个 MCP 入口，请确认网关已升级。" end
    if status and status >= 400 then return "网关拒绝连接（HTTP " .. status .. "）" end
    return "未连接到 Onlyne，请检查本地网关。"
end

local function request(t: any, method: string, params: Object, id: number, token: string?): any
    params._meta = {
        ["io.modelcontextprotocol/protocolVersion"] = version,
        ["io.modelcontextprotocol/clientInfo"] = { name = "tern-onlyne", version = "0.2.0" },
        ["io.modelcontextprotocol/clientCapabilities"] = {},
    }
    return {
        method = "POST", timeout_ms = 15000,
        headers = {
            Authorization = if token and token ~= "" then "Bearer " .. token else nil,
            ["Content-Type"] = "application/json", Accept = "application/json, text/event-stream",
            ["MCP-Protocol-Version"] = version, ["MCP-Method"] = method, ["MCP-Name"] = params.name or params.uri,
        },
        body = t.json.encode({ jsonrpc = "2.0", method = method, params = params, id = id }),
    }
end

local errors: Object = {
    thread_closed = "话题已结束，重新打开后可回复。", conflict = "话题状态已变化，请刷新后再试。",
    forbidden = "当前身份无法执行此操作。", payload_too_large = "消息太长，请缩短后再试。",
    unavailable = "暂时无法确认结果，请先检查话题。", not_found = "找不到话题或消息。",
}

local function client(t: any, url: string, token: string?)
    local sequence = 0
    local function rpc(method: string, params: Object, done: (any?, string?, number) -> (), timeout: number?)
        sequence += 1
        local id = sequence
        local options = request(t, method, params, id, token)
        options.timeout_ms = timeout or options.timeout_ms
        t.fetch(url, options, function(response: any)
            if response.error or response.status ~= 200 then return done(nil, reason(response.status), response.status) end
            local result = decode(t, response.body)
            if not result or result.id ~= id or type(result.result) ~= "table" then
                local code = result and type(result.error) == "table" and (result.error :: any).code
                local message = if code == -32002 then "资源不存在。" elseif code == -32602 then "请检查角色名和资源地址。" else "网关返回了无效结果。"
                return done(nil, message, response.status)
            end
            done(result.result, nil, response.status)
        end)
    end
    local function read(uri: string, done: (any?, string?, number) -> (), timeout: number?)
        rpc("resources/read", { uri = uri }, function(result, err, status)
            if err then return done(nil, err, status) end
            local first = result.contents and result.contents[1]
            if first and first.uri == uri and type(first.blob) == "string" and uri:match("/images/%d+$") then
                return done(first, nil, status)
            end
            local page = first and first.uri == uri and decode(t, first.text)
            if not page then return done(nil, "资源不可用。", status) end
            done(page, nil, status)
        end, timeout)
    end
    local function call(name: string, args: Object, done: Callback)
        rpc("tools/call", { name = name, arguments = args }, function(result, err)
            if err then return done(nil, err) end
            local first = result.content and result.content[1]
            local body = result.structuredContent or (first and decode(t, first.text))
            if result.isError or not body then
                return done(nil, body and (errors[body.code] or body.message) or "操作未确认，请先刷新。")
            end
            done(body, nil)
        end)
    end
    return read, call
end

function M.admin(t: any, url: string)
    assert(M.endpoint(url) == url, "Use a canonical local Onlyne address")
    local endpoint = url:gsub("/chat$", "/user")
    local read, call = client(t, endpoint, t.getenv("ONLYNE_USER_TOKEN") or t.getenv("ONLYNE_MCP_TOKEN"))
    local function status(done: (any?, string?, number) -> ())
        read(M.user, done, 2500)
    end
    local function manage(args: Object, done: Callback) call("manage", args, done) end
    return { status = status, manage = manage }
end

function M.connect(t: any, url: string, role: string)
    assert(M.endpoint(url) == url and (role == "" or M.validRole(role)), "Use a local chat URL and a valid role")
    local token = t.getenv("ONLYNE_MCP_TOKEN")
    local get, call = client(t, url, token)
    local sequence = 0
    local inbox = if role ~= "" then personal(M.inbox, role) else nil
    local watched = { M.topics, M.agents }
    if inbox then table.insert(watched, inbox) end
    local function read(uri: string, done: Callback)
        local base = uri:match("^[^?]+")
        if role ~= "" and (base == M.root or base == M.agents or base == M.inbox or base == M.root .. "/glance" or uri:find(M.topics .. "/", 1, true) == 1) then
            uri = personal(uri, role)
        end
        get(uri, done)
    end
    local function msg(args: Object, done: Callback)
        if role == "" then return done(nil, "先取个名字再发言。") end
        local meta = table.clone(args.meta or {})
        meta.role = role
        call("msg", { delivery_kind = args.delivery_kind, msg = args.msg, meta = meta }, function(body, err)
            if err or type(body.topic) ~= "string" then return done(nil, err or "发送未确认，请检查话题。") end
            done(body, nil)
        end)
    end
    local function listen(alive: () -> boolean, ready: () -> (), update: (string) -> (), closed: (string) -> ())
        sequence += 1
        local options = request(t, "subscriptions/listen", {
            notifications = { resourceSubscriptions = watched },
        }, sequence, token)
        local receive = M.frames(function(raw)
            local event = decode(t, raw)
            if not event then return end
            if event.method == "notifications/subscriptions/acknowledged" then ready()
            elseif event.method == "notifications/resources/updated" and type(event.params) == "table" then
                local uri = (event.params :: Object).uri
                if uri == M.topics or uri == inbox or uri == M.agents then update(uri) end
            end
        end)
        options.timeout_ms = math.huge
        options.stream = function(bytes: string, head: any)
            return alive() and head.status == 200 and receive(bytes)
        end
        t.fetch(url, options, function(resp: any)
            if alive() then closed(reason(resp.status)) end
        end)
    end
    return { read = read, image = get, msg = msg, listen = listen }
end

return M
