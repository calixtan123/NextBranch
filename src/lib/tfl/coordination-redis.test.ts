// @vitest-environment node
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));

import { createDeparturesHandler } from "@/app/api/departures/route";
import { createCoordinatedTflClient } from "./client";
import { createRedisCoordination, keyFingerprint, quotaPolicy, QUOTA_WINDOW_MS } from "./coordination";

type RedisValue = string | number | null | RedisValue[];
const redisHost = process.env.NEXTBRANCH_TEST_REDIS_HOST;

// Minimal RESP2 bridge lets the production REST adapter run the exact EVAL
// payloads against an isolated Redis service without a new application dependency.
function decodeReply(reply: Buffer, offset = 0): [RedisValue, number] | undefined {
  const lineEnd = reply.indexOf("\r\n", offset);
  if (lineEnd === -1) return undefined;
  const head = reply.toString("utf8", offset + 1, lineEnd);
  const start = lineEnd + 2;
  switch (reply[offset]) {
    case 43: return [head, start];
    case 45: throw new Error(head);
    case 58: return [Number(head), start];
    case 36: {
      const size = Number(head);
      if (size === -1) return [null, start];
      const end = start + size;
      return end + 2 <= reply.length ? [reply.toString("utf8", start, end), end + 2] : undefined;
    }
    case 42: {
      let position = start;
      const result: RedisValue[] = [];
      for (let index = 0; index < Number(head); index++) {
        const item = decodeReply(reply, position);
        if (!item) return undefined;
        result.push(item[0]);
        position = item[1];
      }
      return [result, position];
    }
    default: throw new Error("Unexpected Redis response");
  }
}

async function redis(...args: (string | number)[]): Promise<RedisValue> {
  if (!redisHost) throw new Error("Set NEXTBRANCH_TEST_REDIS_HOST to run the Redis replay");
  const command = `*${args.length}\r\n` + args.map(argument => {
    const text = String(argument);
    return `$${Buffer.byteLength(text)}\r\n${text}\r\n`;
  }).join("");
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: redisHost, port: Number(process.env.NEXTBRANCH_TEST_REDIS_PORT ?? 6379) });
    socket.setTimeout(2_000, () => socket.destroy(new Error("Redis replay timed out")));
    socket.once("connect", () => socket.write(command));
    socket.once("error", reject);
    socket.once("close", () => reject(new Error("Redis closed before replying")));
    let buffer = Buffer.alloc(0);
    socket.on("data", bytes => {
      try {
        buffer = Buffer.concat([buffer, bytes]);
        const reply = decodeReply(buffer);
        if (!reply) return;
        resolve(reply[0]);
        socket.destroy();
      } catch (error) {
        socket.destroy();
        reject(error);
      }
    });
  });
}

function makeStore(key: string) {
  return createRedisCoordination({
    url: "https://redis.test",
    token: "test-only",
    key,
    fetcher: async (url, init) => {
      expect(url.toString()).toBe("https://redis.test/");
      expect(init).toMatchObject({ method: "POST", cache: "no-store", redirect: "error", headers: { Authorization: "Bearer test-only" } });
      const request = JSON.parse(String(init?.body)) as string[];
      expect(request[0]).toBe("EVAL");
      return Response.json({ result: await redis(...request) });
    },
  });
}

const namespace = (key: string) => `nextbranch:tfl:{${keyFingerprint(key)}}`;
const quotaKey = (key: string) => `${namespace(key)}:quota`;
const claimKey = (key: string, feed: string) => `${namespace(key)}:cache:v1:${keyFingerprint(feed)}:claim`;
const arrivalsPolicy = { freshMs: 10_000, retainMs: 90_000 };
const station = "940GZZLUCTN";

describe.skipIf(!redisHost)("production EVAL scripts against Redis", () => {
  beforeEach(() => vi.spyOn(console, "info").mockImplementation(() => undefined));
  afterEach(() => vi.restoreAllMocks());

  it("uses Redis time and fencing, and resets the quota only after its full drain", async () => {
    const key = randomUUID();
    const a = makeStore(key), b = makeStore(key);
    const quota = quotaPolicy(0);
    expect(await a.read("feed", arrivalsPolicy, "original", "arrivals", true)).toEqual({ state: "owner" });
    expect(await b.read("feed", arrivalsPolicy, "polling", "arrivals", true)).toEqual({ state: "waiting" });
    expect(await a.admit(quota, "arrivals", "feed", "original")).toBe("quarantine");
    expect(await b.admit(quotaPolicy(1), "arrivals", "feed", "original")).toBe("policy");
    expect(await b.admit(quota, "arrivals", "feed", "original")).toBe("quarantine");
    await redis("ZADD", quotaKey(key), -1_000, "quarantine-until");
    expect(await a.admit(quota, "arrivals", "feed", "original")).toBe("allowed");

    // Simulate lease expiry without a real-time sleep, then verify stale fencing.
    await redis("PEXPIRE", claimKey(key, "feed"), 0);
    expect(await b.read("feed", arrivalsPolicy, "replacement", "arrivals", true)).toEqual({ state: "owner" });
    expect(await a.admit(quota, "arrivals", "feed", "original")).toBe("claim");
    const now = Date.now();
    expect(await b.finish("feed", "replacement", arrivalsPolicy, "new", 0, null)).toBe(true);
    expect(await a.finish("feed", "original", arrivalsPolicy, "old", 0, null)).toBe(false);
    const fresh = await a.read("feed", arrivalsPolicy, "read", "arrivals", false);
    expect(fresh).toMatchObject({ state: "fresh", entry: { value: "new" } });
    expect(fresh.entry?.fetchedAtMs).toBeGreaterThanOrEqual(now - 1_000);
    expect(fresh.entry?.fetchedAtMs).toBeLessThanOrEqual(Date.now() + 1_000);

    // A state reset while traffic was admitted must trigger a new drain barrier.
    await redis("DEL", quotaKey(key));
    await b.read("different", arrivalsPolicy, "after-reset", "arrivals", true);
    expect(await b.admit(quota, "arrivals", "different", "after-reset")).toBe("quarantine");
  });

  it("governs simultaneous admissions across adapters and preserves cooldown", async () => {
    const key = randomUUID();
    const stores = [makeStore(key), makeStore(key)];
    const quota = quotaPolicy(0);
    await redis("ZADD", quotaKey(key), -1, `policy:${QUOTA_WINDOW_MS}:400:300:200`);
    async function batch(traffic: "background" | "arrivals" | "other", count: number) {
      const decisions: string[] = [];
      for (let offset = 0; offset < count; offset += 20) {
        decisions.push(...await Promise.all(Array.from({ length: Math.min(20, count - offset) }, async (_, index) => {
          const store = stores[index % 2]!;
          const token = randomUUID();
          const feed = `${traffic}-${offset + index}`;
          await store.read(feed, arrivalsPolicy, token, traffic, true);
          return store.admit(quota, traffic, feed, token);
        })));
      }
      return decisions.filter(decision => decision === "allowed").length;
    }
    expect(await batch("background", 225)).toBe(200);
    expect(await batch("arrivals", 125)).toBe(100);
    expect(await batch("other", 125)).toBe(100);
    // Policy member remains alongside exactly 400 reservation members.
    expect(await redis("ZCARD", quotaKey(key))).toBe(401);
    await stores[0]!.cooldown({ seconds: 600 }, "original-cooldown");
    await stores[1]!.cooldown({ seconds: 900 }, "original-cooldown");
    await stores[1]!.cooldown({});
    const restarted = makeStore(key);
    await restarted.read("restarted", arrivalsPolicy, "restart", "other", true);
    expect(await restarted.admit(quota, "other", "restarted", "restart")).toBe("cooldown");
    const cooling = Number(await redis("ZSCORE", quotaKey(key), "cooldown"));
    const [seconds, micros] = await redis("TIME") as [string, string];
    const now = Number(seconds) * 1_000 + Math.floor(Number(micros) / 1_000);
    expect(-cooling - now).toBeGreaterThan(590_000);
    expect(-cooling - now).toBeLessThanOrEqual(600_000);
    await redis("ZREM", quotaKey(key), "cooldown");
    expect(await restarted.admit(quota, "other", "restarted", "restart")).toBe("quota");
    // Add a separate prior window at the exact expired edge, using server time.
    const edgeKey = randomUUID();
    const edge = makeStore(edgeKey);
    await redis("ZADD", quotaKey(edgeKey), -1, `policy:${QUOTA_WINDOW_MS}:1:1:0`, now - QUOTA_WINDOW_MS, "arrivals:expired");
    await edge.read("edge", arrivalsPolicy, "edge-token", "arrivals", true);
    expect(await edge.admit(quotaPolicy(399), "arrivals", "edge", "edge-token")).toBe("allowed");
  }, 20_000);

  it("gives simultaneous public route reads of the same feed one simulated attempt", async () => {
    const key = randomUUID();
    await redis("ZADD", quotaKey(key), -1, `policy:${QUOTA_WINDOW_MS}:400:300:200`);
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json([]));
    const createInstance = () => {
      const client = createCoordinatedTflClient({ key, store: makeStore(key), fetcher });
      return createDeparturesHandler({
        now: () => new Date(),
        rateLimit: async () => ({ allowed: true }),
        lineArrivalsFeed: (line, stop, signal, options) => client.getLineArrivalsFeed(line, stop, { ...options, signal }),
      });
    };
    const request = () => new Request(`http://local/api/departures?station=${station}`);
    const responses = await Promise.all([createInstance()(request()), createInstance()(request())]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    const bodies = await Promise.all(responses.map(response => response.json()));
    expect(bodies[0].observedAt).toBe(bodies[1].observedAt);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
