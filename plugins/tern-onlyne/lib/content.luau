--!strict
-- Keep the stored Markdown intact. Only inline public web images and raster data,
-- never turn a sender's file path or platform handle into a local file read.
local Content = {}
local raster = { png = true, jpeg = true, jpg = true, webp = true, gif = true, avif = true }
local function web(src: string): boolean
    return src:match("^https?://[^/%s?#]+/") ~= nil
end
local function image(src: string): boolean
    if web(src) then return true end
    local kind = src:match("^data:image/(%a+);base64,[%w%+/=]+$")
    return kind ~= nil and (raster :: any)[kind] == true
end
local function bare(line: string): string?
    local src = line:match("^%s*(%S+)%s*$")
    if not src or not image(src) then return nil end
    local path = src:match("^[^?#]+") or ""
    local ext = path:lower():match("%.(%a+)$")
    if src:sub(1, 5) == "data:" or (ext and (raster :: any)[ext]) then return src end
    return nil
end

local function prose(line: string): string
    local src = bare(line)
    if src and not src:find("[<>]") then return "![图片](<" .. src .. ">)" end
    -- Disallow implicit local image resolution, including reference-style images.
    -- The label and destination are still useful as normal Markdown links.
    line = line:gsub("!%[()", function(pos: any)
        local dest = line:match("^[^%]]*%]%(%s*<?([^%s>%)]+)", pos)
        return if dest and image(dest) then "![" else "["
    end)
    return (line:gsub("<[iI][mM][gG]%s[^>]*>", function(tag: string)
        local dest = tag:match([=[%s[sS][rR][cC]%s*=%s*['"]?([^%s'">]+)]=])
        if not dest or not image(dest) then return "[图片不可用]" end
        return "![图片](<" .. dest .. ">)"
    end))
end

function Content.markdown(text: string): string
    local out, fence = {}, nil :: string?
    for line in (text .. "\n"):gmatch("([^\n]*)\n") do
        local marker = line:match("^ ? ? ?(```+)") or line:match("^ ? ? ?(~~~+)")
        if fence then
            if marker and marker:sub(1, #fence) == fence and line:match("^%s*[`~]+%s*$") then fence = nil end
        elseif marker then fence = marker
        else line = prose(line) end
        table.insert(out, line)
    end
    return table.concat(out, "\n")
end

-- Single-line surfaces cannot host a Markdown view or a full image.
function Content.preview(text: string): string
    local line = text:match("^%s*([^\r\n]*)") or ""
    if bare(line) or line:match("^data:image/") then return "[图片]" end
    local alt = line:match("^!%[([^%]]*)%]")
    if alt or line:match("^<[iI][mM][gG]%s") then return if alt and alt ~= "" then "[图片] " .. alt else "[图片]" end
    line = line:gsub("^#+%s+", ""):gsub("^>%s+", ""):gsub("%[([^%]]+)%]%([^%)]+%)", "%1")
    line = line:gsub("%*%*(.-)%*%*", "%1"):gsub("`([^`]+)`", "%1")
    return if line == "" then "[图片]" else line
end

return Content
