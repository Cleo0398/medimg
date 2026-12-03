#!lua
-- The attempt was not a failed password check: it stops counting. Counters flagged 1 are cleared altogether.
-- KEYS: log1, log2, ...
-- ARGV: attempt id, then per counter: clear flag (1 or 0)
local id = ARGV[1]
for i = 1, #KEYS do
  if ARGV[1 + i] == '1' then
    redis.call('DEL', KEYS[i])
  else
    redis.call('ZREM', KEYS[i], id)
  end
end
return 0
