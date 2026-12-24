-- One line a container printed becomes one line of our log: where it came from, how serious it is, and what happened.

-- The container's name stands in the folder of its log file. Read once per container; nothing else in that file is looked at.
local names = {}
local function source_of(path)
  local id = path and path:match("/containers/(%x+)/")
  if not id then return nil end
  if names[id] == nil then
    local f = io.open("/var/lib/docker/containers/" .. id .. "/config.v2.json", "r")
    if not f then return nil end                                          -- just made: look again at its next line
    local text = f:read("*a") or ""
    f:close()
    names[id] = text:match('"Name":"/prep404%-core%-v2%-(%a+)') or false
  end
  return names[id] or nil
end

local WORDS = { fatal = "error", panic = "error", crit = "error", critical = "error", error = "error", eror = "error", warn = "warn", warning = "warn", info = "info", notice = "info", log = "info" }
local ERRORS = { "ERROR:", "FATAL:", "PANIC:", "[error]", "[crit]", "[alert]", "[emerg]", "Error: " }
local WARNINGS = { "WARNING", "[warn]" }
local function has(text, words)
  for _, w in ipairs(words) do if text:find(w, 1, true) then return true end end
  return false
end
local function level_of(r)
  local l = r.level or r.lvl
  if type(l) == "number" then return l >= 50 and "error" or l >= 40 and "warn" or l >= 30 and "info" or nil end
  if type(l) == "string" then return WORDS[l:lower()] end
  local status = tonumber(r.status)
  if status then return status >= 500 and "error" or status >= 400 and "warn" or "info" end
  local text = type(r.log) == "string" and r.log or ""
  local word = text:match("%f[%w]level=(%a+)")
  if word then return WORDS[word:lower()] end
  return has(text, ERRORS) and "error" or has(text, WARNINGS) and "warn" or "info"
end

-- People's internet addresses and what stands after a "?" (tokens, emails) do not belong in the log. Our services leave them out
-- themselves; nginx, Caddy, Grafana and the database viewer do not.
local function clean(text)
  text = text:gsub("client: [%x%.:]+", "client: [address]")
  text = text:gsub("%d+%.%d+%.%d+%.%d+", "[address]")
  text = text:gsub('(/[^%s"?]*)%?[^%s"]+', "%1")
  return text
end

local PORTS = { ["4141"] = "identity", ["4142"] = "content", ["4143"] = "assessment", ["4144"] = "battle", ["4145"] = "progress", ["4146"] = "ai", ["4147"] = "billing", ["4148"] = "community" }
local OURS = { identity = true, content = true, assessment = true, battle = true, progress = true, ai = true, billing = true, community = true }
local LEAVE = { log = true, stream = true, file = true, attrs = true, pid = true, hostname = true, v = true, time = true, ts = true, lvl = true, seconds = true, message = true, msg = true, request = true, logger = true }

function shape(tag, timestamp, record)
  local service = source_of(record.file)
  -- not ours, or the log of the logging itself
  if not service or service == "loki" or service == "logs" then return -1, timestamp, record end
  local level = level_of(record)
  if not level then return -1, timestamp, record end                      -- debug
  local ours = OURS[service]
  local out = {}
  for k, v in pairs(record) do if not LEAVE[k] or (ours and k == "seconds") then out[k] = v end end
  -- what an app on somebody's phone sent is filed under the app, not under the service that took it in
  if ours and type(record.event) == "string" and record.event:sub(1, 7) == "client." and type(record.app) == "string" then service = record.app end
  if record.event == "gateway" then
    out.ms = math.floor((tonumber(record.seconds) or 0) * 1000 + 0.5)
    out.upstream = PORTS[tostring(record.upstream or ""):match(":(%d+)$") or ""] or record.upstream
    out.from = tostring(record.from or ""):gsub("^https?://", "")
  end
  if type(record.request) == "table" then                                 -- Caddy
    out.method = record.request.method
    out.path = tostring(record.request.uri or ""):gsub("%?.*", "")
    out.to = record.request.host
  end
  local msg = record.msg or record.message or record.log or ""
  if type(msg) ~= "string" then msg = tostring(msg) end
  if not ours then msg = clean(msg) else msg = msg:gsub("%d+%.%d+%.%d+%.%d+", "[address]") end
  msg = msg:gsub("%s+$", "")
  if msg == "" and record.event == nil then return -1, timestamp, record end
  out.msg = #msg > 4000 and (msg:sub(1, 4000) .. " …") or msg
  out.service = service
  out.level = level
  return 2, timestamp, out
end
