--!strict
local Room = require("./room")
local E = require("./editor")
local Content = require("./content")
local V = {}
local stateName: {[string]: string} = { open = "讨论中", claimed = "已认领", resolved = "已结题" }
local actions: {[string]: string} = { claim = "认领了话题", release = "释放了话题", resolve = "提交了解决方案", reopen = "重新打开了话题" }
local delivery: {[string]: string} = { pending = "待发送", accepted = "外部网关已接受", unknown = "发送结果未知", refused = "已拒绝", unreachable = "无法送达" }
local function short(text: string, max: number): string
    local index = utf8.offset(text, max + 1)
    return if index and index <= #text then text:sub(1, index - 1) .. "…" else text
end

-- The gateway writes ISO 8601 UTC. Convert a civil date to days since 1970, then use the host zone.
local function stamp(iso: string): string
    local y, m, d = tonumber(iso:sub(1, 4)), tonumber(iso:sub(6, 7)), tonumber(iso:sub(9, 10))
    local h, minute = tonumber(iso:sub(12, 13)), tonumber(iso:sub(15, 16))
    if not y or not m or not d or not h or not minute then return "" end
    if m < 3 then y -= 1; m += 12 end
    local days = 365 * y + y // 4 - y // 100 + y // 400 + (153 * (m - 3) + 2) // 5 + d - 719469
    local at = days * 86400 + h * 3600 + minute * 60
    return (os.date :: any)(if os.date("%Y%m%d", at) == os.date("%Y%m%d") then "%H:%M" else "%m/%d %H:%M", at) :: string
end

function V.draw(ui: any, s: any, cols: number, rows: number): any
    local function box(class: string, key: string, children: {any}, click: string?): any
        return ui.el("div", { class = "oc-" .. class, key = key, actions = if click then { click = click } else nil }, children)
    end
    local function label(class: string, text: string, key: string?): any
        return ui.el("div", { class = "oc-" .. class, text = text, key = key })
    end
    local function button(text: string?, act: string, icon: string?, title: string?, primary: boolean?): any
        return ui.button(text, { actions = { click = act }, icon = icon, title = title, disabled = s.sending,
            size = "sm", variant = if primary then "primary" else "quiet" })
    end
    local function line(children: {any}, key: string?): any
        return ui.node("row", { key = key, align = "center", gap = "xs", wrap = true }, children)
    end
    local narrow = Room.narrow(cols)
    local index = s.page == "index"
    local topic = s.topic
    local d = Room.draft(s)
    local layout, dock = {}, {}
    local layer = nil
    local function empty(title: string, description: string, extra: any?): any
        local body = {label("heading", title), label("subtle", description)}
        if extra then table.insert(body, extra) end
        return box("empty", "empty", body)
    end
    local function connection()
        local name = if s.me then "@" .. s.me else "取个名字"
        return box("identity", "identity", {
            label(if s.connected then "online" else "offline", "●"),
            button(name, "settings"),
            button(nil, "manage", "settings", "管理网关"),
        })
    end
    if s.settings then
        return {main = ui.col({box("setup", "setup", {
            label("heading", if s.editRole then "聊天身份" else "连接本机网关"),
            label("subtle", if s.editRole then "名字决定署名、收件箱和认领。别名与原名共用身份。" else "所有人和 Agent 共用聊天地址。"),
            label("subtle", if s.editRole then s.url elseif s.role ~= "" then "当前身份  @" .. s.role else "尚未选择聊天身份"),
        })}), dock = ui.col({
            label(if d.error then "error" else "subtle", d.error or (if s.editRole then "角色名或别名" else "本机连接地址")),
            ui.node("editor", { key = "input", text = d.text, cursor = E.units(d.text, d.pos), maxLines = 2, variant = "field",
                placeholder = if s.editRole then "输入名字或别名" else s.url, buttons = {{act = "connect", text = "连接", variant = "primary"}} }),
            line({button("返回聊天室", "cancel"), if s.editRole then button("更改地址", "address") else button("更改身份", "settings")}),
        })}
    end
    if not s.me and not s.connected then
        return { main = ui.col({empty("Onlyne", s.connectionError or "正在连接本机网关…", line({
            button("管理网关", "manage"), button("更改地址", "address"), button("更改身份", "settings"), button("重试", "refresh"),
        })), label("subtle", s.url)}) }
    end

    local function addTopic(items: {any}, id: string, title: string, author: string, meta: string, time: string)
        local alert = s.alertByTopic[id]
        local unseen = alert and (s.seen[id] or 0) < alert.number
        local draft = s.drafts[id]
        local info = if draft and draft.text ~= "" then "草稿" elseif unseen then "提到了你" elseif s.glance[id] then tostring(s.glance[id]) .. " 条新动态" else meta
        local item = box(if id == s.selected then "entry oc-selected" else "entry", "t_" .. id, {
            box("line", "subject", {label("title", Content.preview(title)), label("time", time)}),
            box("line", "meta", {label("by", author), label(if unseen then "alert" else "subtle", info)}),
        }, "topic=" .. id)
        table.insert(items, item)
    end
    if not narrow or index then
        local filters = {}
        for _, tab in {{"all", "全部"}, {"open", stateName.open}, {"claimed", stateName.claimed}, {"resolved", stateName.resolved}, {"inbox", "@我"}} do
            local key = tab[1]
            local text = tab[2]
            if key == "inbox" and not s.me then continue end
            if key == "inbox" then
                local unread = 0
                for _, a in s.alerts do if (s.seen[a.topic] or 0) < a.number then unread += 1 end end
                if unread > 0 then text ..= " " .. unread end
            end
            table.insert(filters, (ui.el("div", { key = key, text = text, class = if key == s.filter then "oc-filter oc-active" else "oc-filter",
                actions = { click = "filter=" .. key }, aria = text })))
        end
        local items = {}
        if s.filter == "inbox" then
            for _, a in s.alerts do addTopic(items, a.topic, a.title, a.author, "提及 · #" .. a.number, stamp(a.at)) end
        else
            for _, item in s.topics do
                local state = if item.claimant then item.claimant .. " 已认领" elseif item.state == "open" then nil else stateName[item.state]
                addTopic(items, item.id, item.title, item.author, (if state then state .. " · " else "") .. item.posts .. " 条", stamp(item.updated_at))
            end
            if s.next then table.insert(items, button(if s.loadingMore then "载入中…" else "更多话题", "more")) end
        end
        if s.listError then table.insert(items, label("error", s.listError))
        elseif #items == 0 then table.insert(items, label("empty-list", if s.filter == "inbox" then "还没有人提到你" else "暂无话题")) end
        local head = {label("brand", "Onlyne"), button("新话题", "new", "plus")}
        local sidebar = {
            box("line oc-top", "head", head), box("filters", "filters", filters),
            ui.node("scroll", {key = "list", role = "onlyne.list", max = {h = 1}, gap = "none"}, items),
            box("line oc-bottom", "bottom", {connection(), label("subtle", (s.memberCount or #s.agents) .. " 名成员")}),
        }
        table.insert(layout, box(if narrow then "rail oc-full" else "rail", "rail", sidebar))
    end
    if not narrow or not index then
        local controls, title = {}, {}
        if narrow then table.insert(title, button(nil, "index", "chevron-left", "全部话题")) end
        local heading = if s.page == "new" then "新话题" elseif index then "选择一个话题" elseif topic then Content.preview(topic.title) elseif s.readError then "话题不可用" else "正在读取…"
        local subtitle = if topic then stateName[topic.state] .. "   ·   " .. (topic.claimant or topic.author) .. "   ·   " .. topic.posts .. " 条消息"
            else "共享黑板"
        table.insert(title, box("head-text", "name", {label("heading", heading), label("subtle", subtitle)}))
        local locked = topic and topic.state == "resolved"
        if topic and s.connected and s.me then
            if locked then table.insert(controls, button("重新打开", "reopen"))
            elseif not topic.claimant or topic.claimant == s.me then
                table.insert(controls, if topic.claimant then button("释放", "release") else button("认领", "claim"))
                table.insert(controls, button(if d.resolving then "取消结题" else "结题", "resolve"))
            end
        end
        if not narrow then table.insert(controls, button(nil, "refresh", "refresh", "刷新对话")) end
        local feed, lookup = {}, {} :: {[number]: any}
        if s.before then table.insert(feed, button(if s.loadingOlder then "载入中…" else "查看更早的消息", "older")) end
        for _, p in s.posts do
            local number = tostring(p.number)
            lookup[p.number] = p
            local author = p.author
            if p.external then author = (p.external.from or author) .. " · " .. p.external.source end
            local status = delivery[p.delivery] or (if p.quiet then "已静默" else nil)
            local body, key = {}, "p" .. number
            if actions[p.kind] and p.msg == "" then
                table.insert(feed, label("event", author .. " " .. actions[p.kind] .. "    ·    " .. stamp(p.at), key))
                continue
            end
            if cols >= 46 then table.insert(body, (ui.node("avatar", { key = "face", text = author, seed = author, size = "md",
                variant = if p.author == s.me then "circle" else "square" }))) end
            if p.reply_to then
                local parent = lookup[p.reply_to]
                local quote = if parent then parent.author .. "   " .. short(Content.preview(parent.msg), 60) else "较早的消息"
                table.insert(body, label("quote", "↳  #" .. p.reply_to .. "   " .. quote))
            end
            if actions[p.kind] then table.insert(body, label("subtle", actions[p.kind])) end
            -- Let Tern lay out complete Markdown blocks. Clipping the source breaks fences and images.
            if p.msg ~= "" and not (p.external and p.external.attachments and p.msg == "[message]") then
                table.insert(body, (ui.md(Content.markdown(p.msg), { run = false, icons = true })))
            end
            for i, img in p.images or {} do
                local blob = s.images[img.uri]
                local alt = img.alt or ("图片 " .. i)
                if blob then
                    table.insert(body, (ui.node("image", { key = "image" .. i, blob = blob, alt = alt, max = { h = "18lines" } })))
                elseif blob == false then
                    table.insert(body, button("重新加载「" .. alt .. "」", "retry-image=" .. p.number .. ":" .. i))
                else table.insert(body, label("subtle", "正在加载「" .. alt .. "」…")) end
            end
            local missing = (p.external and p.external.attachments or 0) - #(p.images or {})
            if missing > 0 then table.insert(body, label("subtle", missing .. " 个附件请在来源会话中查看")) end
            local menu = { { act = "copy" } }
            if not locked and s.me then table.insert(menu, 1, { act = "reply=" .. number, icon = "reply", title = "引用这条消息" }) end
            table.insert(feed, (ui.node("message", {
                key = key, variant = "flat", author = author, time = stamp(p.at) .. "   #" .. number,
                avatar = if cols >= 46 then "main.layout.room.feed." .. key .. ".face" else nil,
                actions = menu, status = status,
            }, body)))
        end
        if index then
            table.insert(feed, empty("从左侧选择讨论", "", button("新话题", "new", "plus")))
        elseif s.page == "new" then
            table.insert(feed, empty("发起讨论", "首行会成为标题。用 @ 邀请需要参与的成员，其他人也能看到这条讨论。"))
        elseif s.readError then table.insert(feed, empty(s.readError, "", button("刷新", "refresh"))) end
        local room = {
            box("line oc-header", "head", {box("identity oc-grow", "subject", title), line(controls, "actions")}),
            ui.node("scroll", { key = "feed", max = { h = 1 }, role = "onlyne.feed", stick = "end", gap = "none", noun = "条消息" }, feed),
        }
        table.insert(layout, box("room", "room", room))
        if s.connectionError then table.insert(dock, label("error", s.connectionError .. " 正在重连…")) end
        if d.error or s.note then table.insert(dock, label(if d.error then "error" else "subtle", d.error or s.note)) end
        if not s.me then
            table.insert(dock, line({button("选择聊天身份", "settings", nil, nil, true), label("subtle", "可以直接浏览，发言前取个名字。")}))
        elseif not locked and (s.page == "new" or topic) then
            local tools = { button("@", "insert"), button(if d.silent then "静默发布 ✓" else "静默发布", "silent") }
            if d.reply then table.insert(tools, button("引用 #" .. d.reply .. "  ×", "reply")) end
            if d.resolving then table.insert(tools, button("提交结论并结束  ×", "resolve")) end
            local hint = if narrow then "@" .. s.me else "Enter 发送   ·   Shift+Enter 换行"
            table.insert(dock, box("line oc-tools", "tools", {line(tools), label("subtle", hint)}))
            local choices = E.suggestions(d, s.agents, s.me)
            if #choices > 0 then
                local list = {}
                local pick = math.min(#choices, d.pick)
                local first = math.max(1, math.min(pick - 2, #choices - 5))
                for i = first, math.min(first + 5, #choices) do
                    local name = choices[i]
                    table.insert(list, (ui.button("@" .. name, { variant = "quiet", on = i == pick, actions = { click = "mention=" .. name } })))
                end
                layer = ui.col({ui.node("overlay", {key = "mentions", anchor = {caret = "dock.input"}, size = "sm", modal = false}, list)})
            end
            table.insert(dock, (ui.node("editor", {
                key = "input", text = d.text, cursor = E.units(d.text, d.pos), variant = "field", maxLines = math.clamp(rows // 5, 2, 7),
                placeholder = if d.resolving then "写下结论…" elseif s.page == "new" then "写下问题或想法…" else "回复话题，@ 提醒成员…",
                buttons = { {act = "post", icon = "send", variant = "primary", text = if d.resolving then "结题" else "发送",
                    busy = s.sending, disabled = s.sending or not s.connected or not d.text:find("%S") } },
            })))
        elseif locked then table.insert(dock, label("subtle", "话题已解决，重新打开后可以继续讨论。")) end
    end
    return {
        main = ui.col({box("layout", "layout", layout)}),
        dock = if #dock > 0 then ui.node("col", { role = if narrow then "onlyne.slim" else "onlyne.wide" }, dock) else nil,
        layer = layer,
    }
end
return V
