--!strict
-- The window owns placement only. Network traffic and drafts belong to the block on the host.
local kind = "onlyne-chat.room"
local function launch(id: string, title: string, icon: string, how: How)
    tern.command({
        id = id, title = "Onlyne · " .. title, group = "Onlyne", icon = icon,
        run = function(cx: WindowCx)
            local opts: BlockOpts = { focus = true }
            if how == "beside" then
                opts.dir, opts.ratio = "right", 0.34
            end
            if not cx:new_block(kind, if id == "gateway" then { "gateway" } else nil, how, opts) then
                cx:toast("error", "Onlyne", "暂时无法打开聊天室")
            end
        end,
    })
end

launch("open", "打开聊天室", "message", "tab")
launch("sidebar", "侧栏聊天", "sidebar", "beside")
launch("peek", "浮窗速览", "broadcast", "glimpse")

launch("gateway", "管理网关", "settings", "tab")

tern.chrome.status(function(pane: StatusPaneInfo)
    if pane and pane.block == kind then return nil end
    return { { text = "Onlyne", icon = "message", command = "plugin.onlyne-chat.peek" } }
end)
