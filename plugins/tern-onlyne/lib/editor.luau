--!strict
-- Luau strings use byte indices. Tern's editor reports zero-based UTF-16 offsets.
local E = {}
type Snapshot = { text: string, pos: number }
export type Draft = {
    text: string, pos: number, history: { Snapshot }, pick: number, dismissed: boolean,
    reply: number?, retry: string?, error: string?, resolving: boolean?, silent: boolean?,
}
function E.new(text: string?): Draft
    local value = text or ""
    return { text = value, pos = #value, history = {}, pick = 1, dismissed = false }
end

function E.units(text: string, pos: number): number
    local units = 0
    for i, code in utf8.codes(text) do
        if i > pos then break end
        units += if code > 0xffff then 2 else 1
    end
    return units
end

local function bytes(text: string, offset: number): number
    for i, code in utf8.codes(text) do
        offset -= if code > 0xffff then 2 else 1
        if offset < 0 then return i - 1 end
    end
    return #text
end

function E.changed(d: Draft)
    d.error, d.retry, d.pick, d.dismissed = nil, nil, 1, false
end

function E.replace(d: Draft, from: number, to: number, inserted: string)
    local result = d.text:sub(1, from) .. inserted .. d.text:sub(to + 1)
    if result == d.text then return end
    if #result > 65536 then d.error = "消息太长，请缩短后再试。"; return end
    if #d.history >= 24 then table.remove(d.history, 1) end
    table.insert(d.history, { text = d.text, pos = d.pos })
    d.text, d.pos = result, from + #inserted
    E.changed(d)
end

function E.edit(d: Draft, ev: any)
    if ev.len ~= E.units(d.text, #d.text) then return end
    E.replace(d, bytes(d.text, ev.from), bytes(d.text, ev.to), ev.text)
    d.pos = bytes(d.text, ev.cursor)
end

function E.undo(d: Draft)
    local last = table.remove(d.history)
    if not last then return end
    d.text, d.pos = last.text, last.pos
    E.changed(d)
end

function E.key(d: Draft, key: any): boolean
    local name = key.name
    local jump = key.ctrl or key.meta
    if name == "z" and jump then E.undo(d)
    elseif name == "left" or name == "backspace" then
        local prev = if jump then 0 else (utf8.offset(d.text, -1, d.pos + 1) or 1) - 1
        if name == "left" then d.pos = prev else E.replace(d, prev, d.pos, "") end
    elseif name == "right" or name == "delete" then
        local after = if jump then #d.text else (utf8.offset(d.text, 2, d.pos + 1) or #d.text + 1) - 1
        if name == "right" then d.pos = after else E.replace(d, d.pos, after, "") end
    elseif name == "home" then d.pos = 0
    elseif name == "end" then d.pos = #d.text
    elseif name == "enter" and key.shift then E.replace(d, d.pos, d.pos, "\n")
    elseif key.text and key.text ~= "" and (name == "paste" or not jump) then E.replace(d, d.pos, d.pos, key.text)
    else return false end
    return true
end

function E.suggestions(d: Draft, agents: {string}, me: string?): ({string}, number?)
    local options = {}
    if d.dismissed or d.silent then return options, nil end
    local before = d.text:sub(1, d.pos)
    local at, prefix = before:match("()@([^%s@,;!?:/()]*)$")
    local start = tonumber(at)
    if not start or not prefix or (start > 1 and before:sub(start - 1, start - 1):match("[%w_.+@\\%-\128-\255]")) then
        return options, nil
    end
    for _, name in agents do
        if name ~= me and name:lower():sub(1, #prefix) == prefix:lower() then table.insert(options, name) end
    end
    return options, start
end

function E.complete(d: Draft, agents: {string}, me: string?, pick: string?)
    local options, start = E.suggestions(d, agents, me)
    local name = pick or options[d.pick] or options[1]
    if not start or not name or not table.find(options, name) then return end
    E.replace(d, start - 1, d.pos, "@" .. name .. " ")
end

function E.trigger(d: Draft)
    local needsSpace = d.pos > 0 and not d.text:sub(d.pos, d.pos):match("%s")
    d.silent = false
    E.replace(d, d.pos, d.pos, if needsSpace then " @" else "@")
end

return E
