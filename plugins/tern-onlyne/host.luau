--!strict
local MCP = require("./lib/mcp")
local Gateway = require("./lib/gateway")
local Manager = require("./lib/manager")
local Room = require("./lib/room")
local Editor = require("./lib/editor")
local View = require("./lib/view")

local mounted: {[number]: any} = {}
local closing = false
local gateway: any
local function changed()
    for _, s in mounted do
        if s.alive() then
            if s.url == gateway.url then
                if gateway.phase == "running" or gateway.phase == "external" then
                    if s.manage then Manager.refresh(s) else Room.reconnect(s) end
                elseif gateway.phase == "stopped" then s.status, s.form = nil, nil end
            end
            s.render()
        end
    end
end

gateway = Gateway.new(tern, changed)
local function init(cx: BlockCx, args: {string}, saved: any): any
    local pane = cx.pane
    local s: any = { manage = args[1] == "gateway", narrow = Room.narrow(cx.cols) }
    mounted[pane] = s
    s.alive = function()
        if closing or mounted[pane] ~= s then return false end
        for _, p in tern.pane.list() do if p.pane == pane then return true end end
        mounted[pane] = nil
        return false
    end
    s.open = function(url: string, role: string) return MCP.connect(tern, url, role) end
    s.blob = function(data: string, mime: string) return cx:blob(tern.base64.decode(data), mime) end
    s.admin = function(url: string) return MCP.admin(tern, url) end
    s.timer = tern.timer
    s.emptyArray = tern.json.array
    s.persist = function() cx:save() end
    s.render = function() cx:render() end
    s.remember = function(url: string, role: string)
        tern.kv.set("chat.url", url)
        tern.kv.set("chat.role", role)
        s.status = nil
    end
    s.focus = function() s.requestFocus = true end
    s.scroll = function(to: string) cx:frame({ { "scroll", "main.layout.room.feed", to } }) end
    s.key = function()
        return "tern:" .. pane .. ":" .. os.time() .. ":" .. math.floor(tern.now() * 1000) .. ":" .. math.random(1, 100000000)
    end
    local target = (saved and saved.url) or tern.getenv("ONLYNE_MCP_URL") or tern.kv.get("chat.url") or gateway.url
    local address, oldRole = MCP.restore(target)
    local role = (saved and saved.role) or oldRole or tern.kv.get("chat.role") or ""
    if not MCP.validRole(role) then role = "" end
    if saved and address then
        saved = { url = address, role = role, page = saved.page, selected = saved.selected,
            drafts = saved.drafts, seen = saved.seen }
    end
    Room.init(s, address or gateway.url, role, saved)
    if s.manage then Manager.refresh(s) end
    return s
end

local function back(s: any)
    s.manage, s.confirm, s.form = false, nil, nil
    Room.resize(s, s.cols or 0)
    Room.reconnect(s)
end

tern.block.define("room", {
    mode = "screen", chat = false, font = "sans", features = { "edit", "undo" },
    init = init,
    unmount = function(s: any, cx: BlockCx) if mounted[cx.pane] == s then mounted[cx.pane] = nil end end,
    title = function(s: any) return if s.manage then "Onlyne 网关" else "Onlyne" end,
    save = Room.save,
    resize = function(s: any, cols: number) Room.resize(s, cols) end,
    view = function(s: any, cx: BlockCx)
        s.cols, s.narrow = cx.cols, Room.narrow(cx.cols)
        local view = if s.manage then Manager.draw(tern.ui, s, gateway) else View.draw(tern.ui, s, cx.cols, cx.rows)
        -- Loading a topic can unmount the composer. Queue focus with the frame
        -- that actually draws it, and leave ongoing IME composition alone.
        local hasInput = false
        for _, child in (view.dock and view.dock.c) or {} do
            if child.k == "editor" and child.p.key == "input" then hasInput = true; break end
        end
        if hasInput and (not s.hasInput or s.requestFocus) then
            cx:frame({ { "focus", "dock.input" } })
        end
        s.hasInput, s.requestFocus = hasInput, false
        return view
    end,
    key = function(s: any, key: Key)
        if s.manage then
            if Manager.key(s, key) then return true end
            if key.name == "escape" then back(s); return true end
            return false
        end
        return Room.key(s, key)
    end,
    event = function(s: any, ev: UiEvent)
        if ev.ev == "action" and ev.act then
            if s.manage then
                if ev.act == "chat" then back(s)
                elseif ev.act == "address" or ev.act == "identity" then
                    back(s); Room.action(s, if ev.act == "address" then "address" else "settings")
                else Manager.action(s, gateway, ev.act, ev.value) end
            elseif ev.act == "manage" then s.manage = true; Manager.refresh(s)
            else Room.action(s, ev.act, ev.value) end
        elseif ev.ev == "focus" and ev.id == "dock.input" then
            s.focus()
        elseif not s.sending and ev.id == "dock.input" then
            if s.manage and (not s.form or s.busy) then return end
            local d = if s.manage then s.form.draft else Room.draft(s)
            if ev.ev == "edit" then Editor.edit(d, ev)
            elseif ev.ev == "undo" then Editor.undo(d) end
        end
    end,
})

tern.on("unload", function()
    closing = true
    gateway.close()
    table.clear(mounted)
end)
