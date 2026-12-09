#!lua
-- Reserves a slot for one attempt on every counter, or says why not.
-- KEYS: log1, block1, log2, block2, ...
-- ARGV: now (ms), attempt id, then per counter: limit, window (ms)
-- Returns {0} admitted | {1, remaining ms} blocked (longest) | {2} busy. Nothing is written unless admitted.
local now = tonumber(ARGV[1])
local id = ARGV[2]
local n = #KEYS / 2

local longest = 0
for i = 1, n do
  local untilMs = redis.call('GET', KEYS[2 * i])
  if untilMs then
    local remaining = tonumber(untilMs) - now
    if remaining > longest then longest = remaining end
  end
end
if longest > 0 then return {1, longest} end

for i = 1, n do
  local base = 2 + 2 * (i - 1)
  local limit = tonumber(ARGV[base + 1])
  local window = tonumber(ARGV[base + 2])
  redis.call('ZREMRANGEBYSCORE', KEYS[2 * i - 1], '-inf', now - window)
  if redis.call('ZCARD', KEYS[2 * i - 1]) >= limit then return {2} end
end

for i = 1, n do
  local base = 2 + 2 * (i - 1)
  redis.call('ZADD', KEYS[2 * i - 1], now, id)
  redis.call('PEXPIRE', KEYS[2 * i - 1], tonumber(ARGV[base + 2]))
end
return {0}
