--!strict
local E = require("./editor")
local MCP = require("./mcp")
local Manager = {}
local names: {[string]: string} = { checking = "检查端口", starting = "正在启动", running = "Tern 托管中",
    stopping = "正在停止", external = "独立网关", stopped = "已停止", failed = "无法启动" }
local prompts: {[string]: {string}} = {
    link = {"对端节点名", "对端地址"},
    role = {"本地角色", "别名，可留空"},
}
local hints: {[string]: {string}} = {
    link = {"对端管理页显示的节点名", "对端的 /mcp/gateway 地址"},
    role = {"输入角色名", "输入别名，或直接保存"},
}

-- Process ownership stays in the supervisor. Management follows the selected chat address.
function Manager.refresh(s: any, args: any?)
    if s.busy then return end
    local admin = s.admin(s.url)
    s.busy, s.problem, s.done = true, nil, nil
    local url = s.url
    local function callback(data: any, err: string?)
        if not s.alive() then return end
        s.busy = false
        if url ~= s.url then return end
        if err or not data or not data.node or not data.roles or not data.peers or not data.endpoints then
            s.problem = err or "请检查网关版本。"
            if not args then s.status = nil end
        else
            s.status, s.problem = data, nil
            if args then
                s.form = nil
                s.done = if args.action == "link" then "已保存连接。请在对端也添加本网关。" elseif args.action == "sync" then "同步完成。" else "已保存。"
            end
        end
        s.render()
    end
    if args then admin.manage(args, callback) else admin.status(callback) end
end

local function field(s: any, step: number)
    local f = s.form
    f.step, f.draft = step, E.new(f.values[step])
    s.problem = nil
    s.focus()
end

local function submit(s: any)
    local f = s.form
    local value: string = f.draft.text:match("^%s*(.-)%s*$") or ""
    local link = f.action == "link"
    if link and f.step == 1 and (value == "" or value:find("%s") or value == s.status.node) then
        s.problem = "填写对端的节点名，不能与本机相同。"; return
    elseif link and f.step == 2 and (value:find("[%s?#@]") or not value:match("^https?://")) then
        s.problem = "填写网关地址，不要包含凭据或查询参数。"; return
    elseif not link and (f.step == 1 or value ~= "") and not MCP.validRole(value) then
        s.problem = "请输入有效的名字。"; return
    end
    f.values[f.step] = value
    if f.step < #prompts[f.action] then field(s, f.step + 1); return end
    if link then
        Manager.refresh(s, {action = "link", node = f.values[1], url = f.values[2]})
    else
        Manager.refresh(s, {action = "role", role = f.values[1], alias = if value ~= "" then value else nil})
    end
end

function Manager.action(s: any, g: any, action: string, value: any?)
    if s.busy then return end
    s.problem, s.done = nil, nil
    if action == "cancel" then s.confirm, s.form = nil, nil
    elseif action == "previous" and s.form and s.form.step > 1 then
        s.form.values[s.form.step] = s.form.draft.text
        field(s, s.form.step - 1)
    elseif action == "submit" and s.form then submit(s)
    elseif action == "refresh" then Manager.refresh(s)
    elseif action == "sync" then Manager.refresh(s, {action = "sync"})
    elseif action == "link" or action == "role" then
        local values = {}
        if action == "link" and value and s.status then
            local peer = s.status.peers[tonumber(value)]
            if peer then values = {peer.node, peer.url} end
        end
        s.form = { action = action, values = values }
        field(s, 1)
    elseif action == "pause" or action == "resume" then
        local peer = s.status and s.status.peers[tonumber(value)]
        if peer then Manager.refresh(s, {action = action, node = peer.node}) end
    elseif action == "unalias" then Manager.refresh(s, {action = "unalias", alias = value})
    elseif s.url == g.url then
        if action == "start" then g.start()
        elseif action == "auto" then g.toggle()
        elseif action == "stop" or action == "restart" then s.confirm = action
        elseif action == "confirm" and s.confirm then g.stop(s.confirm == "restart"); s.confirm = nil end
    end
end

function Manager.key(s: any, key: any): boolean
    if key.name == "escape" then
        if not s.form and not s.confirm then return false end
        s.form, s.confirm, s.problem = nil, nil, nil
        return true
    end
    if not s.form or s.busy then return false end
    if key.name == "enter" then submit(s); return true end
    return E.key(s.form.draft, key)
end

function Manager.draw(ui: any, s: any, g: any): any
    local function btn(text: string, action: string, primary: boolean?): any
        return ui.button(text, { actions = { click = action }, variant = if primary then "primary" else "quiet", size = "sm", disabled = s.busy })
    end
    local function label(class: string, text: string): any return ui.el("div", { class = "oc-" .. class, text = text }) end
    local function row(items: {any}): any return ui.node("row", { align = "center", gap = "sm", wrap = true }, items) end
    local function mono(text: string): any return ui.text({ui.span(text, "mono")}) end
    local status = s.status
    local f = s.form
    if f then
        local fields: {any} = {label("brand", if f.action == "link" then "连接网关" else "角色与别名")}
        if f.action == "link" then
            table.insert(fields, label("subtle", "双方将共享看板并自动同步角色。请只添加信任的网关，跨机器须使用 HTTPS 和网关令牌。"))
        else table.insert(fields, label("subtle", "别名和原名共用署名、收件箱、认领和阅读进度。")) end
        for i = 1, f.step - 1 do table.insert(fields, row({label("subtle", prompts[f.action][i]), mono(f.values[i])})) end
        local d = f.draft
        local last = f.step == #prompts[f.action]
        local actions = {btn("取消", "cancel")}
        if f.step > 1 then table.insert(actions, btn("上一步", "previous")) end
        return { main = ui.col({ui.el("div", {class = "oc-manager"}, fields)}), dock = ui.col({
            label(if s.problem then "error" else "subtle", s.problem or prompts[f.action][f.step]),
            ui.node("editor", {key = "input", text = d.text, cursor = E.units(d.text, d.pos), variant = "field", maxLines = 2,
                placeholder = hints[f.action][f.step], buttons = {{act = "submit", text = if last then "保存" else "下一步", variant = "primary", busy = s.busy}}}),
            row(actions),
        }) }
    end
    local own = s.url == g.url
    local phase = if own then g.phase else if status then "external" else "checking"
    local fields: {any} = { row({label("brand", "Onlyne 网关"), btn(if s.busy then "读取中…" else "刷新", "refresh")}), row({
        label(if phase == "running" or phase == "external" then "online" else "offline", "●"),
        label("heading", names[phase]), label("subtle", if own and g.pid then "PID " .. g.pid else ""),
    }) }
    if own and g.note then table.insert(fields, label(if phase == "failed" then "error" else "subtle", g.note)) end
    if phase == "running" and s.confirm then
        local action = if s.confirm == "restart" then "重启" else "停止"
        table.insert(fields, label("error", action .. "会断开当前所有客户端。已发布的消息保留在本地。"))
        table.insert(fields, row({btn("确认" .. action, "confirm", true), btn("取消", "cancel")}))
    elseif phase == "running" then
        table.insert(fields, row({btn("重启", "restart"), btn("停止", "stop")}))
    elseif own and (phase == "failed" or phase == "stopped") then
        table.insert(fields, row({btn(if g.externalOnly then "检查连接" else "启动网关", "start", true)}))
    end
    if own and not g.externalOnly then
        table.insert(fields, row({btn(if g.auto then "随 Tern 启动 ✓" else "随 Tern 启动", "auto"), label("subtle", "关闭聊天面板后网关仍在运行")}))
    end
    if s.problem or s.done then table.insert(fields, label(if s.problem then "error" else "subtle", s.problem or s.done)) end
    table.insert(fields, ui.rule("聊天接入") :: any)
    table.insert(fields, mono(s.url))
    if status then
        table.insert(fields, label("subtle", if status.auth.chat then "已启用聊天令牌" else "本机连接"))
        table.insert(fields, row({label("heading", "本地角色"), btn("添加角色或别名", "role")}))
        if #status.roles == 0 then
            table.insert(fields, label("subtle", "暂无本地角色。首次发言时会自动添加，也可以在这里创建。"))
        else table.insert(fields, label("members", table.concat(status.roles, "  ·  "))) end
        for alias, role in status.aliases do
            table.insert(fields, row({mono("@" .. alias .. " → @" .. role), btn("移除别名", "unalias=" .. alias)}))
        end
        table.insert(fields, ui.rule("网关互联") :: any)
        table.insert(fields, row({label("subtle", "本机节点"), mono(status.node)}))
        if status.mode == "direct" then
            table.insert(fields, mono(status.endpoints.gateway))
            table.insert(fields, row({btn("连接网关", "link", true), btn("立即同步", "sync"),
                label("subtle", if status.auth.gateway then "已启用网关令牌" else "限本机")}))
        end
        for i, peer in status.peers do
            local items = {mono(peer.node), label("subtle", table.concat(peer.agents, " · "))}
            if peer.url and status.mode == "direct" then
                table.insert(items, btn(if peer.paused then "恢复同步" else "暂停同步", (if peer.paused then "resume=" else "pause=") .. i))
                table.insert(items, btn("编辑", "link=" .. i))
            end
            table.insert(fields, row(items))
        end
        if #status.sources > 0 then table.insert(fields, label("members", "外部来源  " .. table.concat(status.sources, " · "))) end
    end
    if own and g.file and phase ~= "external" then
        table.insert(fields, ui.rule("配置文件") :: any)
        table.insert(fields, mono(g.file))
    end
    return { main = ui.col({ui.el("div", {class = "oc-manager"}, fields)}),
        dock = ui.col({row({btn("打开聊天室", "chat", true), btn("更改身份", "identity"), btn("更改聊天地址", "address")})}) }
end
return Manager
