import type { BudgetStore, ReserveResult } from "../store.js";

/**
 * Runs one Redis command, given as strings, and returns its reply.
 * Each Redis client spells this differently, so the stores take this one function.
 */
export type RedisSend = (command: string[]) => Promise<unknown>;

export interface RedisStoreOptions {
  /**
   * Prefix for every key. The default is a Redis Cluster hash tag, so all of a store's keys share one slot,
   * which one atomic script needs.
   */
  prefix?: string;
  /** Clock in milliseconds, for tests. */
  now?: () => number;
}

// One script for every operation, so each runs as a single atomic step in Redis.
// Per budget key K: K:used and K:reserved are counters, K:holds is a sorted set of reservation IDs by expiry time,
// and K:amounts maps each reservation ID to its amount. PREFIX:hold:ID lists the budget keys of one reservation.
// Amounts stay strings end to end, so large integers never pass through Lua's number formatting.
export const SCRIPT = `
local op = ARGV[1]
local prefix = ARGV[2]
local now = tonumber(ARGV[3])

local function num(v) return tonumber(v or '0') or 0 end

local function purge(k)
  local expired = redis.call('ZRANGEBYSCORE', k .. ':holds', '-inf', now)
  for _, id in ipairs(expired) do
    local amount = redis.call('HGET', k .. ':amounts', id)
    if amount then redis.call('DECRBY', k .. ':reserved', amount) end
    redis.call('HDEL', k .. ':amounts', id)
    redis.call('ZREM', k .. ':holds', id)
  end
end

if op == 'reserve' then
  local id = ARGV[4]
  local ttl = tonumber(ARGV[5])
  local holdKey = prefix .. ':hold:' .. id
  if redis.call('EXISTS', holdKey) == 1 then return {-1} end
  for i, k in ipairs(KEYS) do
    purge(k)
    local base = 5 + (i - 1) * 3
    local amount = tonumber(ARGV[base + 1])
    local limit = tonumber(ARGV[base + 2])
    local taken = num(redis.call('GET', k .. ':used')) + num(redis.call('GET', k .. ':reserved'))
    if taken + amount > limit then
      local available = limit - taken
      if available < 0 then available = 0 end
      return {0, i, tostring(available)}
    end
  end
  for i, k in ipairs(KEYS) do
    local base = 5 + (i - 1) * 3
    local amount = ARGV[base + 1]
    local expireAt = tonumber(ARGV[base + 3])
    redis.call('INCRBY', k .. ':used', 0)
    redis.call('INCRBY', k .. ':reserved', amount)
    redis.call('ZADD', k .. ':holds', now + ttl, id)
    redis.call('HSET', k .. ':amounts', id, amount)
    redis.call('HSET', holdKey, k, amount)
    local keep = math.max(expireAt, now + ttl) + 86400000
    for _, s in ipairs({':used', ':reserved', ':holds', ':amounts'}) do
      redis.call('PEXPIREAT', k .. s, keep)
    end
  end
  redis.call('PEXPIRE', holdKey, ttl + 60000)
  return {1}
end

if op == 'settle' or op == 'release' then
  local id = ARGV[4]
  local holdKey = prefix .. ':hold:' .. id
  local hold = redis.call('HGETALL', holdKey)
  if #hold == 0 then return {0} end
  local spent = {}
  for i = 5, #ARGV, 2 do spent[ARGV[i]] = ARGV[i + 1] end
  for j = 1, #hold, 2 do
    local k = hold[j]
    local amount = redis.call('HGET', k .. ':amounts', id)
    if amount then
      redis.call('DECRBY', k .. ':reserved', amount)
      redis.call('HDEL', k .. ':amounts', id)
      redis.call('ZREM', k .. ':holds', id)
      if op == 'settle' then redis.call('INCRBY', k .. ':used', spent[k] or amount) end
    end
  end
  redis.call('DEL', holdKey)
  return {1}
end

if op == 'usage' then
  local out = {}
  for _, k in ipairs(KEYS) do
    purge(k)
    table.insert(out, tostring(num(redis.call('GET', k .. ':used'))))
    table.insert(out, tostring(num(redis.call('GET', k .. ':reserved'))))
  end
  return out
end

return redis.error_reply('kinde-ai-policy: unknown operation ' .. tostring(op))
`;

async function sha1(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A BudgetStore on any Redis that runs Lua scripts, reached through `send`. */
export function scriptedStore(send: RedisSend, options: RedisStoreOptions = {}): BudgetStore {
  const prefix = options.prefix ?? "{kinde-ai-policy}";
  const now = options.now ?? Date.now;
  let shaPromise: Promise<string> | undefined;
  const k = (key: string) => `${prefix}:${key}`;

  async function run(keys: string[], args: string[]): Promise<unknown[]> {
    const sha = await (shaPromise ??= sha1(SCRIPT));
    const tail = [String(keys.length), ...keys, ...args];
    try {
      return (await send(["EVALSHA", sha, ...tail])) as unknown[];
    } catch (error) {
      if (!String((error as Error)?.message ?? error).includes("NOSCRIPT")) throw error;
      return (await send(["EVAL", SCRIPT, ...tail])) as unknown[];
    }
  }

  return {
    async reserve(id, entries, ttlMs) {
      const args = ["reserve", prefix, String(now()), id, String(Math.ceil(ttlMs))];
      for (const e of entries) args.push(String(e.amount), String(e.limit), String(Number.isFinite(e.expiresAt) ? e.expiresAt : now() + 366 * 86_400_000));
      const reply = await run(entries.map((e) => k(e.key)), args);
      const status = Number(reply[0]);
      if (status === -1) throw new Error(`Reservation ${id} already exists.`);
      if (status === 1) return { ok: true };
      const index = Number(reply[1]) - 1;
      return { ok: false, key: entries[index]!.key, available: Number(reply[2]) } satisfies ReserveResult;
    },

    async settle(id, spent) {
      const args = ["settle", prefix, String(now()), id];
      for (const [key, amount] of Object.entries(spent)) args.push(k(key), String(Math.ceil(amount)));
      await run([], args);
    },

    async release(id) {
      await run([], ["release", prefix, String(now()), id]);
    },

    async usage(keys) {
      if (keys.length === 0) return {};
      const reply = await run(keys.map(k), ["usage", prefix, String(now())]);
      return Object.fromEntries(keys.map((key, i) => [key, { used: Number(reply[i * 2]), reserved: Number(reply[i * 2 + 1]) }]));
    },
  };
}
