import "server-only";

import { createHash, randomUUID } from "node:crypto";

export type Traffic = "arrivals" | "background" | "other";
export type Admission = "allowed" | "quota" | "cooldown" | "policy" | "quarantine" | "claim";
export type CachePolicy = { freshMs: number; retainMs: number };
export type CacheEntry = { value: string; fetchedAtMs: number; ageMs: number };
export type CacheRead = {
  state: "fresh" | "owner" | "waiting" | "deferred" | "missing";
  entry?: CacheEntry;
};

export type CooldownDelay = { seconds?: number; untilMs?: number };

export interface CoordinationStore {
  read(key: string, policy: CachePolicy, token: string, traffic: Traffic, claim: boolean): Promise<CacheRead>;
  finish(key: string, token: string, policy: CachePolicy, value: string | null, ageMs: number, failure: Traffic | null): Promise<boolean>;
  admit(policy: QuotaPolicy, traffic: Traffic, key: string, token: string): Promise<Admission>;
  cooldown(delay: CooldownDelay, writeId?: string): Promise<void>;
}

export const CLAIM_MS = 12_000;
export const FAILED_REFRESH_MS = 2_000;
export const ADMISSION_SEND_MS = 1_000;
// Redis scores truncate TIME to milliseconds. Leave that millisecond unused
// so the 61-second reservation window still covers a real 60-second interval.
export const RESERVATION_SEND_MS = ADMISSION_SEND_MS - 1;
// Enlarge the reservation window by the longest permitted admission-to-send delay.
export const QUOTA_WINDOW_MS = 60_000 + ADMISSION_SEND_MS;
export const COOLDOWN_FALLBACK_MS = 30_000;

export type QuotaPolicy = { total: number; arrivals: number; background: number };
export function quotaPolicy(outsideReserve: number): QuotaPolicy {
  if (!Number.isInteger(outsideReserve) || outsideReserve < 0 || outsideReserve > 400) {
    throw new Error("Invalid TfL outside reserve");
  }
  const total = 400 - outsideReserve;
  const arrivals = Math.min(300, total);
  return { total, arrivals, background: Math.max(0, arrivals - 100) };
}

export function keyFingerprint(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

const dbTime = `
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
`;

const readCache = dbTime + `
local value = redis.call('GET', KEYS[1])
local fetchedAt = tonumber(redis.call('GET', KEYS[2]))
local age = fetchedAt and math.max(0, now - fetchedAt)
if value and age and age < tonumber(ARGV[2]) then
  return {'fresh', value, fetchedAt, age}
end
if not age or age >= tonumber(ARGV[3]) then value = false end
local state = 'missing'
if redis.call('EXISTS', KEYS[3]) == 1 then
  state = 'waiting'
elseif redis.call('EXISTS', KEYS[4]) == 1
  or (ARGV[5] == 'background' and redis.call('EXISTS', KEYS[5]) == 1) then
  state = 'deferred'
elseif ARGV[6] == '1' then
  redis.call('SET', KEYS[3], ARGV[1], 'PX', ARGV[4])
  state = 'owner'
end
if value then return {state, value, fetchedAt, age} end
return {state}
`;

const finishCache = dbTime + `
if redis.call('GET', KEYS[3]) ~= ARGV[1] then return 0 end
if ARGV[2] == '1' then
  local age = tonumber(ARGV[5])
  local ttl = tonumber(ARGV[4]) - age
  if ttl > 0 then
    redis.call('SET', KEYS[1], ARGV[3], 'PX', ttl)
    redis.call('SET', KEYS[2], tostring(now - age), 'PX', ttl)
  end
  redis.call('DEL', KEYS[4], KEYS[5])
elseif ARGV[6] ~= '' then
  local failedKey = ARGV[6] == 'background' and KEYS[5] or KEYS[4]
  redis.call('SET', failedKey, '1', 'PX', ARGV[7])
end
redis.call('DEL', KEYS[3])
return 1
`;

// Policy, reservations, quarantine and cooldown share one persistent key. Its
// loss cannot leave a surviving policy marker that authorizes a fresh window.
const admitAttempt = dbTime + `
if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 'claim' end
local window = tonumber(ARGV[3])
local policy = table.concat({'policy', ARGV[3], ARGV[4], ARGV[5], ARGV[6]}, ':')
if not redis.call('ZSCORE', KEYS[1], policy) then
  if redis.call('ZCOUNT', KEYS[1], -1, -1) ~= 0 then return 'policy' end
  redis.call('ZADD', KEYS[1], -1, policy, -(now + window), 'quarantine-until')
  return 'quarantine'
end
local quarantine = tonumber(redis.call('ZSCORE', KEYS[1], 'quarantine-until'))
if quarantine then
  if now < -quarantine then return 'quarantine' end
  redis.call('ZREM', KEYS[1], 'quarantine-until')
end
local cooling = tonumber(redis.call('ZSCORE', KEYS[1], 'cooldown'))
if cooling then
  if now < -cooling then return 'cooldown' end
  redis.call('ZREM', KEYS[1], 'cooldown')
end
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, now - window)
local total = 0
local arrivals = 0
local background = 0
for _, member in ipairs(redis.call('ZRANGEBYSCORE', KEYS[1], 0, '+inf')) do
  total = total + 1
  if string.sub(member, 1, 1) ~= 'o' then arrivals = arrivals + 1 end
  if string.sub(member, 1, 1) == 'b' then background = background + 1 end
end
local traffic = ARGV[2]
if total >= tonumber(ARGV[4])
  or (traffic ~= 'other' and arrivals >= tonumber(ARGV[5]))
  or (traffic == 'background' and background >= tonumber(ARGV[6])) then
  return 'quota'
end
redis.call('ZADD', KEYS[1], now, traffic .. ':' .. ARGV[7])
return 'allowed'
`;

const recordCooldown = dbTime + `
if redis.call('EXISTS', KEYS[2]) == 1 then return 1 end
local duration = tonumber(ARGV[1])
local absolute = tonumber(ARGV[2])
if absolute then duration = absolute - now end
if not duration or duration < 0 then duration = tonumber(ARGV[3]) end
local untilTime = now + duration
local previous = tonumber(redis.call('ZSCORE', KEYS[1], 'cooldown'))
if not previous or untilTime > -previous then
  redis.call('ZADD', KEYS[1], -untilTime, 'cooldown')
end
redis.call('SET', KEYS[2], '1', 'PX', 10000)
return 1
`;

const cacheStates = ["fresh", "owner", "waiting", "deferred", "missing"] as const;
const admissions = ["allowed", "quota", "cooldown", "policy", "quarantine", "claim"] as const;
const coordinationError = () => new Error("TfL coordination unavailable");

/** The REST endpoint must target one writable Redis database shared by every use of the key. */
export function createRedisCoordination({
  url, token, key, fetcher = fetch,
}: { url: string; token: string; key: string; fetcher?: typeof fetch }): CoordinationStore {
  const endpoint = new URL(url);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !token) {
    throw coordinationError();
  }
  const namespace = `nextbranch:tfl:{${keyFingerprint(key)}}`;
  const quotaKey = `${namespace}:quota`;
  const cacheKey = (key: string) => `${namespace}:cache:v1:${keyFingerprint(key)}`;
  const keys = (key: string) => ["value", "fetched", "claim", "failed", "background-failed"]
    .map(suffix => `${cacheKey(key)}:${suffix}`);

  async function evaluate(script: string, keys: string[], args: (string | number)[]): Promise<unknown> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(coordinationError());
        }, ADMISSION_SEND_MS);
      });
      const call = (async () => {
        const response = await fetcher(endpoint, {
          method: "POST",
          body: JSON.stringify(["EVAL", script, keys.length, ...keys, ...args.map(String)]),
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          cache: "no-store",
          redirect: "error",
          signal: controller.signal,
        });
        if (!response.ok) throw coordinationError();
        const body = await response.json();
        if (!body || typeof body !== "object" || "error" in body || !("result" in body)) throw coordinationError();
        return body.result;
      })();
      return await Promise.race([call, timeout]);
    } catch {
      throw coordinationError();
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async read(key, policy, token, traffic, claim) {
      const result = await evaluate(readCache, keys(key), [token, policy.freshMs, policy.retainMs, CLAIM_MS, traffic, Number(claim)]);
      if (!Array.isArray(result) || !cacheStates.includes(result[0])) throw coordinationError();
      const state: CacheRead["state"] = result[0];
      if (result.length === 1 && state !== "fresh") return { state };
      const [, value, fetchedAtMs, ageMs] = result;
      if (result.length !== 4 || typeof value !== "string" || !Number.isFinite(fetchedAtMs) || !Number.isFinite(ageMs)) {
        throw coordinationError();
      }
      return { state, entry: { value, fetchedAtMs, ageMs } };
    },
    async finish(key, token, policy, value, ageMs, failure) {
      const result = await evaluate(finishCache, keys(key), [token, Number(value !== null), value ?? "", policy.retainMs, ageMs, failure ?? "", FAILED_REFRESH_MS]);
      if (result !== 0 && result !== 1) throw coordinationError();
      return result === 1;
    },
    async admit(policy, traffic, key, token) {
      const result = await evaluate(admitAttempt, [quotaKey, `${cacheKey(key)}:claim`], [token, traffic, QUOTA_WINDOW_MS, policy.total, policy.arrivals, policy.background, randomUUID()]);
      if (!admissions.includes(result as Admission)) throw coordinationError();
      return result as Admission;
    },
    async cooldown({ seconds, untilMs }, writeId = randomUUID()) {
      const duration = seconds === undefined ? "" : seconds * 1_000;
      const marker = `${namespace}:cooldown-write:${keyFingerprint(writeId)}`;
      const result = await evaluate(recordCooldown, [quotaKey, marker], [duration, untilMs ?? "", COOLDOWN_FALLBACK_MS]);
      if (result !== 1) throw coordinationError();
    },
  };
}
