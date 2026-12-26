--!strict
-- One supervisor per Tern host VM. Never signal a process solely on the basis of a PID or port.
local MCP = require("./mcp")
local Gateway = {}
local function bun(t: any): string
    local override = t.getenv("ONLYNE_TERN_BUN")
    if override and override ~= "" then return override end
    local home = t.getenv("HOME") or ""
    for _, path in { home .. "/.bun/bin/bun", home .. "/.local/bin/bun", "/opt/homebrew/bin/bun", "/usr/local/bin/bun", "/usr/bin/bun" } do
        if t.fs.exists(path) then return path end
    end
    return "bun"
end

local function settings(t: any, state: any)
    local attach = t.getenv("ONLYNE_MCP_URL")
    if attach and attach ~= "" then
        state.externalOnly = true
        state.url = assert(MCP.restore(attach), "ONLYNE_MCP_URL 需要本机 MCP 地址。")
        state.base = state.url:match("^(.-)/mcp/")
        return
    end
    local custom = t.getenv("ONLYNE_TERN_CONFIG")
    local file = custom or (t.plugin.data .. "/board.json")
    state.file = file
    local source = if not custom and not t.fs.exists(file) then t.plugin.dir .. "/board.example.json" else file
    local data = t.json.decode(t.fs.read(source, 1024 * 1024))
    local server = data.server or {}
    local bind = t.getenv("ONLYNE_BIND") or server.bind or MCP.defaultHost
    local port = tonumber(t.getenv("ONLYNE_PORT") or server.port or MCP.defaultPort)
    assert(port and port % 1 == 0 and port > 0 and port <= 65535, "托管网关需要固定端口。")
    local host = if bind == "::1" then "[::1]" else bind
    state.base = "http://" .. host .. ":" .. tostring(port)
    state.url = assert(MCP.endpoint(state.base .. "/mcp/chat"), "仅支持本机网关。")
    if source ~= file then
        -- Match the standalone daemon's default store so switching launchers preserves discussions.
        local home = t.getenv("HOME")
        if home and home ~= "" then data.storage.directory = home .. "/.local/share/onlyne" end
        state.initial = t.json.encode(data, true)
    else state.initial = nil end
end

function Gateway.new(t: any, changed: () -> ())
    local g: any = { phase = "stopped", url = MCP.default, auto = t.kv.get("auto") ~= false }
    local generation, failures = 0, 0
    local child: any = nil
    local closed, restarting = false, false
    local function phase(value: string, note: string?)
        g.phase, g.note = value, note
        if not closed then changed() end
    end
    local function configure(): boolean
        local ok, err = pcall(settings, t, g)
        if not ok then phase("failed", "检查网关配置。" .. tostring(err):sub(1, 150)) end
        return ok
    end
    local function launch(token: number)
        if closed or token ~= generation or child then return end
        local entry = t.plugin.dir .. "/dist/gateway.js"
        if not t.fs.exists(entry) then entry = t.plugin.dir .. "/daemon.ts" end
        local ok, result = pcall(function()
            if g.initial and not t.fs.exists(g.file) then
                t.fs.mkdir(t.plugin.data)
                t.fs.write(g.file, g.initial)
            end
            return t.process.spawn({bun(t), entry, "serve", g.file}, {
                cwd = t.plugin.dir,
                stderr = function(line: string)
                    if closed or token ~= generation or g.phase == "stopping" then return end
                    local parsed, item = pcall(t.json.decode, line)
                    if parsed and type(item) == "table" and (item :: any).message == "onlyne.board.listening" then
                        g.started = os.time()
                        failures = 0
                        phase("running")
                    end
                end,
                exit = function(result: any)
                    if closed or token ~= generation then return end
                    child, g.pid, g.started = nil, nil, nil
                    if g.phase == "stopping" then
                        local again = restarting
                        restarting = false
                        phase("stopped")
                        if again then g.start() end
                        return
                    end
                    failures += 1
                    phase("failed", "网关退出（" .. tostring(result.status) .. "），请检查配置、端口和 Bun。")
                    if g.auto and failures <= 3 then
                        t.timer(1000 * 2 ^ (failures - 1), function()
                            if not closed and generation == token and g.auto then g.start() end
                        end)
                    end
                end,
            })
        end)
        if not ok then phase("failed", "无法启动网关，请检查 Bun 和配置文件。" ); return end
        child, g.pid = result, result.pid
        phase("starting")
    end
    function g.start()
        if child or closed or g.phase == "checking" then return end
        generation += 1
        local token = generation
        if not configure() then return end
        phase("checking")
        MCP.admin(t, g.url).status(function(info: any, err: string?, status: number)
            if closed or token ~= generation then return end
            if info and info.node and info.endpoints and info.roles then
                phase("external", "已连接独立网关。请从原终端控制进程。")
            elseif status ~= 0 then
                phase("failed", err or "端口已被其他服务占用。")
            elseif g.externalOnly then phase("failed", "外部网关暂时不可用。")
            else launch(token) end
        end)
    end
    function g.stop(restart: boolean)
        if not child or g.phase == "stopping" then return end
        restarting = restart
        phase("stopping")
        child:kill("terminate")
    end
    function g.toggle()
        t.kv.set("auto", not g.auto)
        g.auto = not g.auto
        changed()
    end
    function g.close()
        closed = true
        generation += 1
        if child then child:kill("terminate") end
    end
    if g.auto then g.start() else configure() end
    return g
end
return Gateway
