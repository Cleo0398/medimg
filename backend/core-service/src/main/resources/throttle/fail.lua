#!lua
-- Confirms a failed password check on every counter; a counter that reaches its limit starts a block (once).
-- KEYS: log1, block1, log2, block2, ...
-- ARGV: now (ms), attempt id, then per counter: limit, window (ms), block (ms)
-- Returns a flat list {counter number, failures, ...} for every block started. The block end is stored as a value;
-- the key's expiry only cleans up.
local now = tonumber(ARGV[1])
local id = ARGV[2]
local n = #KEYS / 2
local started = {}

for i = 1, n do
  local base = 2 + 3 * (i - 1)
  local limit = tonumber(ARGV[base + 1])
  local window = tonumber(ARGV[base + 2])
  local block = tonumber(ARGV[base + 3])
  local log = KEYS[2 * i - 1]
  local blockKey = KEYS[2 * i]
  local untilMs = redis.call('GET', blockKey)
  if not (untilMs and tonumber(untilMs) > now) then
    redis.call('ZREMRANGEBYSCORE', log, '-inf', now - window)
    redis.call('ZADD', log, now, id)
    redis.call('PEXPIRE', log, window)
    local failures = redis.call('ZCARD', log)
    if failures >= limit then
      redis.call('SET', blockKey, tostring(now + block), 'PX', block)
      redis.call('DEL', log)
      started[#started + 1] = i
      started[#started + 1] = failures
    end
  end
end
return started
