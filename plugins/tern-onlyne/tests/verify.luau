--!strict
-- Run with luau tests/verify.luau. The mock records the requests built by the real Luau adapters.
local M = require("../lib/mcp")
local Room = require("../lib/room")
local Content = require("../lib/content")
local link = "https://example.org/banner.png?width=480"
assert(Content.markdown(link) == "![图片](<" .. link .. ">)")
assert(Content.markdown("~~~\n" .. link .. "\n~~~") == "~~~\n" .. link .. "\n~~~")
assert(Content.markdown("![x](file:///local.png)") == "[x](file:///local.png)")
assert(Content.preview("![示意图](" .. link .. ")") == "[图片] 示意图")
local Manager = require("../lib/manager")
local Gateway = require("../lib/gateway")
local url, role = M.restore("http://127.0.0.1:3996/mcp/tern")
assert(url == M.default and role == "tern")
assert(not M.endpoint("http://127.0.0.1:3996/mcp/user"))
assert(not M.endpoint("http://example.net:3996/mcp/chat"))
assert(not M.validRole("all") and not M.validRole("a/b"))
local payloads: {any} = {}
local function encode(data: any): string
    table.insert(payloads, data)
    return tostring(#payloads)
end
local function decode(data: string): any return payloads[tonumber(data) :: number] end
local status = {node = "east", roles = {"tern"}, peers = {}, aliases = {}, auth = {}, endpoints = {chat = M.default}}
local env: {[string]: string} = {ONLYNE_MCP_TOKEN = "chat-token", ONLYNE_USER_TOKEN = "admin-token", ONLYNE_MCP_URL = M.default}
local last: any
local stream: any
local t: any = {
    getenv = function(k: string) return env[k] end,
    kv = {get = function() return nil end},
    json = {encode = encode, decode = decode},
    fetch = function(address: string, options: any, done: any)
        local req = decode(options.body)
        local p = req.params
        local admin = p.uri == M.user or p.name == "manage"
        assert(address == (if admin then "http://127.0.0.1:3996/mcp/user" else M.default))
        assert(options.headers.Authorization == (if admin then "Bearer admin-token" else "Bearer chat-token"))
        assert(options.headers["MCP-Method"] == req.method)
        last = p
        local body: any = {}
        if options.stream then stream = options.stream; return end
        if p.uri then
            local data: any = if admin then status else {me = "tern", agents = {"tern"}, items = {}}
            body.contents = {{uri = p.uri, text = encode(data)}}
        else body.structuredContent = if admin then status else {topic = "topic1"} end
        done({status = 200, body = encode({id = req.id, result = body})})
    end,
}
local function noop() end
local function live() return true end
local g = Gateway.new(t, noop)
assert(g.phase == "external")
local chat = M.connect(t, M.default, "名")
chat.read(M.inbox .. "?limit=100", noop)
assert(last.uri == M.inbox .. "?limit=100&role=%E5%90%8D")
chat.read(M.topics .. "/a?limit=20", noop)
assert(last.uri == M.topics .. "/a?limit=20&role=%E5%90%8D")
chat.msg({msg = "hello", meta = {topic = "a"}}, noop)
assert(last.name == "msg" and last.arguments.meta.role == "名" and last.arguments.meta.topic == "a")
local count = 0
chat.listen(live, noop, function() count += 1 end, noop)
local watched = last.notifications.resourceSubscriptions
assert(table.find(watched, M.inbox .. "?role=%E5%90%8D") and table.find(watched, M.topics) and table.find(watched, M.agents))
for _, uri in {M.inbox .. "?role=other", M.inbox .. "?role=%E5%90%8D", M.agents} do
    stream("data: " .. encode({method = "notifications/resources/updated", params = {uri = uri}}) .. "\n\n", {status = 200})
end
assert(count == 2)
local s: any = { url = M.default, admin = function(address: string) return M.admin(t, address) end,
    alive = live, render = noop, focus = noop, manage = true, persist = noop, remember = noop,
    open = function(address: string, name: string) return M.connect(t, address, name) end }
-- Tern protects the metatable of every decoded JSON array, even an empty roster.
local guest = table.clone(s)
guest.manage = false
local names = setmetatable({} :: {string}, { __metatable = "array" })
guest.open = function()
    return {
        read = function(_: string, done: any) done({ agents = names, aliases = {} }) end,
        listen = noop,
    }
end
Room.init(guest, M.default, "", nil)
assert(guest.me == nil and guest.memberCount == 0)
table.insert(names, "reader")
Room.reconnect(guest)
assert(guest.agents[1] == "reader" and guest.agents ~= names)
local photo = M.topics .. "/a/posts/1/images/1"
local incoming: any
guest.client.read = function(_: string, done: any)
    done({ topic = { id = "a", posts = 1 }, posts = { items = {
        { number = 1, images = { { uri = photo, mimeType = "image/png" } } },
    } } })
end
guest.client.image = function(uri: string, done: any) assert(uri == photo); incoming = done end
guest.blob = function(data: string, mime: string) assert(mime == "image/png"); return "cached-" .. data end
Room.show(guest, "topic", "a")
incoming(nil, "offline")
assert(guest.images[photo] == false)
Room.action(guest, "retry-image", "1:1")
incoming({ blob = "png", mimeType = "image/png" })
assert(guest.images[photo] == "cached-png")
Room.show(guest, "topic", "a")
Room.show(guest, "index")
incoming({ blob = "late", mimeType = "image/png" })
assert(guest.images[photo] == nil)
Room.init(s, M.default, "tern", {url = M.default, role = "tern", drafts = { [""] = {text = "draft"} }})
assert(Room.draft(s).text == "draft")
for _, name in {"other", "tern"} do
    Room.action(s, "settings")
    s.settings.text = name
    Room.action(s, "connect")
    assert(s.role == name and s.url == M.default)
    assert(Room.draft(s).text == (if name == "tern" then "draft" else ""))
end
Manager.refresh(s)
assert(s.status.node == "east")
Manager.action(s, g, "link")
for _, text in {"west", "http://127.0.0.1:3997/mcp/gateway"} do
    s.form.draft.text = text
    Manager.action(s, g, "submit")
end
assert(last.arguments.action == "link" and last.arguments.node == "west" and last.arguments.url == "http://127.0.0.1:3997/mcp/gateway")
Manager.action(s, g, "sync")
assert(last.name == "manage" and last.arguments.action == "sync")
print("ok - Tern chat identity, scoped notifications, local bearer headers, drafts, external daemon and manager")
