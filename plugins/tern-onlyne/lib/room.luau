--!strict
local MCP = require("./mcp")
local Editor = require("./editor")
local Room = {}
local labels = { acknowledgement = "已折叠纯确认回复", duplicate = "已折叠重复消息", unchanged = "话题状态未变" }
local serial = 0

function Room.narrow(cols: number): boolean return cols < 88 end
function Room.draft(s: any): Editor.Draft
    if s.settings then return s.settings end
    local id = s.selected or ""
    if not s.drafts[id] then s.drafts[id] = Editor.new() end
    return s.drafts[id]
end

function Room.save(s: any)
    local drafts: {[string]: any} = {}
    for key, d in s.drafts do
        if d.text ~= "" or d.reply then
            drafts[key] = { text = d.text, reply = d.reply, silent = d.silent, resolving = d.resolving, retry = d.retry }
        end
    end
    return { url = s.url, role = s.role, selected = s.selected, page = s.page, drafts = drafts, seen = s.seen }
end

local function restore(s: any, saved: any)
    s.drafts, s.seen, s.page, s.selected = {}, {}, "index", nil
    if not saved or saved.url ~= s.url or saved.role ~= s.role then return end
    s.seen = saved.seen or {}
    if saved.page == "new" then s.page = "new"
    elseif saved.page == "topic" and saved.selected then s.page, s.selected = "topic", saved.selected end
    for key, data in saved.drafts or {} do
        local d = Editor.new(data.text)
        d.reply, d.silent, d.resolving, d.retry = data.reply, data.silent, data.resolving, data.retry
        s.drafts[key] = d
    end
end

-- Keep only a contiguous suffix when a disconnected client missed a whole page.
function Room.merge(older: {any}, newer: {any}): {any}
    if #older == 0 or #newer == 0 or older[#older].number + 1 < newer[1].number then return newer end
    local out = {}
    for _, p in older do if p.number < newer[1].number then table.insert(out, p) end end
    for _, p in newer do table.insert(out, p) end
    return out
end

local raster = { ["image/png"] = true, ["image/jpeg"] = true, ["image/gif"] = true, ["image/webp"] = true }

-- Fetch only the selected topic's images. Never follow a sender-supplied resource path.
local function loadImages(s: any)
    local client, navigation = s.client, s.navigation
    for _, post in s.posts do
        for i, img in post.images or {} do
            if s.imageRequests >= 2 then return end
            local uri = MCP.topics .. "/" .. s.selected .. "/posts/" .. post.number .. "/images/" .. i
            if img.uri ~= uri or s.images[uri] ~= nil or s.loadingImages[uri] then continue end
            s.loadingImages[uri] = true
            s.imageRequests += 1
            client.image(uri, function(data: any, err: string?)
                if client ~= s.client or navigation ~= s.navigation or not s.alive() then return end
                s.imageRequests -= 1
                s.loadingImages[uri] = nil
                s.images[uri] = false
                if not err and data and data.mimeType == img.mimeType and (raster :: any)[data.mimeType] and type(data.blob) == "string" then
                    local ok, blob = pcall(s.blob, data.blob, data.mimeType)
                    if ok and type(blob) == "string" then s.images[uri] = blob end
                end
                s.render()
                loadImages(s)
            end)
        end
    end
end

local function detail(s: any, older: boolean?)
    local id, client = s.selected, s.client
    if not id or (older and (not s.before or s.loadingOlder)) then return end
    local uri = MCP.topics .. "/" .. id .. "?limit=30"
    if older then
        s.loadingOlder = true
        uri ..= "&before=" .. s.before
    else
        s.fetchId += 1
    end
    local request, navigation = s.fetchId, s.navigation
    client.read(uri, function(data: any, err: string?)
        if client ~= s.client or navigation ~= s.navigation or not s.alive() then return end
        if older then s.loadingOlder = false elseif request ~= s.fetchId then return end
        if err or not data.topic or data.topic.id ~= id then
            s.readError = err or "话题加载失败。"
        else
            s.readError = nil
            local page = data.posts.items
            if older then
                s.posts = Room.merge(page, s.posts)
            else
                s.topic, s.posts = data.topic, Room.merge(s.posts, page)
                s.seen[id] = data.topic.posts
                s.glance[id] = nil
            end
            local first = s.posts[1]
            s.before = if first and first.number > 1 then first.number else nil
            loadImages(s)
            s.persist()
        end
        s.render()
    end)
end

function Room.show(s: any, page: string, id: string?)
    s.navigation += 1
    s.page, s.selected, s.note, s.readError = page, id, nil, nil
    s.topic, s.posts, s.before, s.loadingOlder = nil, {}, nil, false
    s.images, s.loadingImages, s.imageRequests = {}, {}, 0
    if id then detail(s) end
    if page ~= "index" then s.focus() end
end

function Room.resize(s: any, cols: number)
    s.narrow = Room.narrow(cols)
    if not s.narrow and s.page == "index" and s.connected and not s.settings and not s.manage and s.topics[1] then
        Room.show(s, "topic", s.topics[1].id)
    end
end

local function topics(s: any, older: boolean?)
    if older and (not s.next or s.loadingMore) then return end
    local uri = MCP.topics .. "?limit=30"
    if s.filter ~= "all" and s.filter ~= "inbox" then uri ..= "&state=" .. s.filter end
    if older then uri = s.next end
    s.listId += 1
    local request = s.listId
    s.loadingMore = older == true
    s.client.read(uri, function(data: any, err: string?)
        if request ~= s.listId or not s.alive() then return end
        s.loadingMore = false
        if err or not data.items then s.listError = err or "话题列表加载失败。"; s.render(); return end
        s.listError = nil
        local items = if older then s.topics else {}
        local ids: {[string]: boolean} = {}
        for _, row in items do ids[row.id] = true end
        local current
        for _, row in data.items do
            if not ids[row.id] then table.insert(items, row); ids[row.id] = true end
            if row.id == s.selected then current = row end
        end
        s.topics, s.next = items, if type(data.next) == "string" then data.next else nil
        if s.page == "index" and not s.settings and not s.narrow and not s.manage then
            local first = items[1]
            if first then Room.show(s, "topic", first.id) else Room.show(s, "new") end
        elseif not older and s.selected and (not s.topic or not current or s.topic.revision ~= current.revision) then
            detail(s)
        end
        s.render()
    end)
end

local function summaries(s: any)
    s.summaryId += 1
    local request = s.summaryId
    s.client.read(MCP.inbox .. "?limit=100", function(data: any, err: string?)
        if request ~= s.summaryId or not s.alive() or err or not data.items then return end
        local alerts, byTopic = {}, {} :: {[string]: any}
        for i = #data.items, 1, -1 do
            local item = data.items[i]
            if not byTopic[item.topic] then
                table.insert(alerts, item)
                byTopic[item.topic] = item
            end
        end
        s.alerts, s.alertByTopic = alerts, byTopic
        s.render()
    end)
    s.client.read(MCP.root .. "/glance", function(data: any, err: string?)
        if request ~= s.summaryId or not s.alive() or err or not data.items then return end
        s.glance = {}
        for _, row in data.items do
            local id = row.uri:match("/topics/([%w_%-]+)$")
            if id and id ~= s.selected then s.glance[id] = row.count end
        end
        s.render()
    end)
end

local function refresh(s: any)
    if not s.connected then return end
    topics(s)
    if s.me then summaries(s) end
end

local function start(s: any)
    s.epoch += 1
    local epoch = s.epoch
    local function live(): boolean return epoch == s.epoch and s.alive() end
    local function disconnect(reason: string)
        if not live() then return end
        s.connected, s.connectionError = false, reason
        s.render()
        s.timer(s.delay, function() if live() then start(s) end end)
        s.delay = math.min(s.delay * 2, 15000)
    end
    s.client.read(MCP.root, function(root: any, err: string?)
        if not live() then return end
        if err or not root or not root.agents or (s.role ~= "" and not root.me) then return disconnect(err or "无法读取 Onlyne 黑板。") end
        local function roster(data: any)
            if not data or not data.agents then return end
            -- Tern marks decoded arrays with a protected metatable. Sort a plain copy.
            s.me = if s.role ~= "" and type(data.me) == "string" then data.me else nil
            s.agents = {}
            for _, name in ipairs(data.agents) do table.insert(s.agents, name) end
            s.memberCount = #s.agents
            for alias, role in data.aliases or {} do
                if role ~= s.me then table.insert(s.agents, alias) end
            end
            table.sort(s.agents)
        end
        roster(root)
        local scheduled = false
        -- Subscribe before fetching snapshots. A change during a read queues a fresh snapshot.
        s.client.listen(live, function()
            s.connected, s.connectionError, s.delay = true, nil, 750
            refresh(s)
            s.render()
        end, function(uri: string)
            if uri == MCP.agents then
                s.client.read(MCP.agents, function(data: any, problem: string?)
                    if live() and not problem then roster(data); s.render() end
                end)
                return
            end
            if scheduled then return end
            scheduled = true
            s.timer(85, function()
                scheduled = false
                if live() then refresh(s) end
            end)
        end, disconnect)
    end)
end

function Room.reconnect(s: any)
    if not s.connected then start(s) end
end

local function reset(s: any, url: string, role: string, saved: any)
    s.epoch += 1
    s.url, s.role, s.client = url, role, s.open(url, role)
    s.connected, s.delay, s.me, s.connectionError = false, 750, nil, nil
    s.agents, s.alerts, s.alertByTopic, s.glance, s.topics, s.filter = {}, {}, {}, {}, {}, "all"
    s.next, s.listError, s.note, s.readError = nil, nil, nil, nil
    s.topic, s.posts, s.before, s.settings, s.loadingOlder = nil, {}, nil, nil, false
    s.images, s.loadingImages, s.imageRequests = {}, {}, 0
    s.listId += 1
    s.summaryId += 1
    s.navigation += 1
    restore(s, saved)
    if not s.manage then start(s) end
end

function Room.init(s: any, url: string, role: string, saved: any)
    s.epoch, s.listId, s.summaryId, s.fetchId, s.navigation = 0, 0, 0, 0, 0
    s.previous = {}
    reset(s, url, role, saved)
end

local function configure(s: any)
    local url, role = s.url, s.role
    if s.editRole then
        role = s.settings.text:match("^%s*(.-)%s*$") or ""
        if not MCP.validRole(role) then s.settings.error = "用 1 至 40 个字母、汉字、数字、下划线或连字符命名，保留 all。"; return end
    else
        url = MCP.endpoint(s.settings.text)
        if not url then s.settings.error = "请填写本机地址，例如 " .. MCP.default; return end
    end
    s.previous[s.url .. "#" .. s.role] = Room.save(s)
    local saved = s.previous[url .. "#" .. role]
    if not saved and s.role == "" and url == s.url then
        saved = { url = url, role = role, page = s.page, selected = s.selected }
    end
    s.remember(url, role)
    reset(s, url, role, saved)
    s.persist()
end

local function submit(s: any, kind: string?)
    if s.sending or not s.connected or not s.me then return end
    if s.page == "index" or (s.selected and not s.topic) then return end
    local d = Room.draft(s)
    local writing = not kind
    local action = kind or (if d.resolving then "resolve" else "post")
    local body = if writing then d.text else ""
    if writing and not body:find("%S") then return end
    if Editor.units(body, #body) > 16384 then d.error = "最多可发送 16,384 个字符。"; return end
    serial += 1
    local key = if writing and d.retry then d.retry else s.key() .. ":" .. serial
    local meta: any = { key = key, topic = s.selected }
    if writing then
        d.retry = key
        meta.reply_to = d.reply
        if d.silent then meta.mentions = s.emptyArray() end
    end
    local id = s.selected
    s.sending, d.error, s.note = true, nil, nil
    s.client.msg({ delivery_kind = action, msg = body, meta = meta }, function(result: any, err: string?)
        if not s.alive() then return end
        s.sending = false
        if err then
            d.error = err
        else
            if writing then s.drafts[id or ""] = nil end
            if not id then Room.show(s, "topic", result.topic) end
            s.note = if result.quiet then "消息已发布，提醒已限流。" elseif result.folded then (labels :: any)[result.folded] else nil
        end
        refresh(s)
        s.persist()
        s.render()
    end)
end

function Room.action(s: any, act: string, value: any?)
    if s.sending then return end
    if act == "settings" or act == "address" then
        s.editRole = act == "settings"
        s.settings = Editor.new(if s.editRole then s.role else s.url)
        s.focus()
        return
    end
    if s.settings then
        if act == "connect" then configure(s) elseif act == "cancel" then s.settings = nil end
        return
    end
    local d = Room.draft(s)
    if act == "refresh" then
        if s.connected then refresh(s) else s.connectionError = nil; start(s) end
    elseif act == "filter" and table.find({ "all", "open", "claimed", "resolved", "inbox" }, value) then
        s.filter, s.topics, s.next = value, {}, nil
        topics(s)
    elseif act == "new" or act == "index" then Room.show(s, act)
    elseif act == "topic" and type(value) == "string" and string.match(value, "^[%w_%-]+$") then Room.show(s, "topic", value)
    elseif act == "more" then topics(s, true)
    elseif act == "older" then detail(s, true)
    elseif act == "retry-image" and s.selected and type(value) == "string" then
        local number, i = string.match(value, "^(%d+):(%d+)$")
        if number and i then
            local uri = MCP.topics .. "/" .. s.selected .. "/posts/" .. number .. "/images/" .. i
            if s.images[uri] == false then s.images[uri] = nil; loadImages(s) end
        end
    elseif act == "reply" then d.reply = tonumber(value); Editor.changed(d); s.focus()
    elseif act == "resolve" then d.resolving = not d.resolving; Editor.changed(d); s.focus()
    elseif act == "silent" then d.silent = not d.silent; Editor.changed(d)
    elseif act == "insert" then Editor.trigger(d); s.focus()
    elseif act == "mention" then Editor.complete(d, s.agents, s.me, value); s.focus()
    elseif act == "post" then submit(s)
    elseif act == "claim" or act == "release" or act == "reopen" then submit(s, act) end
end

function Room.key(s: any, key: any): boolean
    if s.sending or (not s.me and not s.settings) then return false end
    local name = key.name
    if (key.ctrl or key.meta) and name == "n" and not s.settings then Room.show(s, "new"); return true end
    if not s.settings and s.page == "index" then
        if name == "n" then Room.show(s, "new"); return true end
        return false
    end
    local d = Room.draft(s)
    if not s.settings and not key.shift and (name == "enter" or name == "tab" or name == "up" or name == "down" or name == "escape") then
        local choices = Editor.suggestions(d, s.agents, s.me)
        if #choices > 0 then
            if name == "escape" then d.dismissed = true
            elseif name == "up" or name == "down" then d.pick = (d.pick - 1 + (if name == "up" then -1 else 1)) % #choices + 1
            else Editor.complete(d, s.agents, s.me) end
            return true
        end
    end
    if name == "escape" then
        if s.settings then s.settings = nil
        elseif d.resolving then Room.action(s, "resolve")
        elseif d.reply then Room.action(s, "reply")
        elseif s.narrow then Room.show(s, "index")
        else return false end
    elseif name == "enter" and not key.shift then
        if s.settings then configure(s) else submit(s) end
    elseif not s.settings and name == "tab" then Room.action(s, "insert")
    elseif not s.settings and (name == "page_up" or name == "page_down") then s.scroll(if name == "page_up" then "page-up" else "page-down")
    elseif s.settings or not s.topic or s.topic.state ~= "resolved" then return Editor.key(d, key)
    else return false end
    return true
end

return Room
