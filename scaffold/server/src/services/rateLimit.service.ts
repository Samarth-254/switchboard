import { getRedis } from '../redis.js';

const TAKE_TOKEN_LUA = `
local key = KEYS[1]
local cap = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local vals = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(vals[1])
local ts = tonumber(vals[2])
if tokens == nil or ts == nil then
  tokens = cap
  ts = nowMs
else
  local elapsed = math.max(0, nowMs - ts)
  tokens = math.min(cap, tokens + (elapsed * rate) / 1000)
  ts = nowMs
end
if tokens >= 1 then
  tokens = tokens - 1
  redis.call('HMSET', key, 'tokens', tokens, 'ts', ts)
  redis.call('PEXPIRE', key, 10000)
  return 0
else
  redis.call('HMSET', key, 'tokens', tokens, 'ts', ts)
  redis.call('PEXPIRE', key, 10000)
  local waitMs = math.ceil((1 - tokens) * 1000 / rate)
  if waitMs < 1 then waitMs = 1 end
  return waitMs
end
`;

const SET_COOLDOWN_LUA = `
local key = KEYS[1]
local ms = math.ceil(tonumber(ARGV[1]))
if ms <= 0 then return 0 end
local cur = redis.call('PTTL', key)
if cur < ms then
  redis.call('SET', key, '1', 'PX', ms)
end
return 1
`;

export async function takeToken(workspace: string): Promise<number> {
  const res = await getRedis().eval(TAKE_TOKEN_LUA, 1, `sb:rl:${workspace}`, 8, 4);
  return Number(res);
}

export async function cooldownLeftMs(workspace: string): Promise<number> {
  const pttl = await getRedis().pttl(`sb:cd:${workspace}`);
  return pttl > 0 ? pttl : 0;
}

export async function setCooldown(workspace: string, ms: number): Promise<void> {
  await getRedis().eval(SET_COOLDOWN_LUA, 1, `sb:cd:${workspace}`, ms);
}
