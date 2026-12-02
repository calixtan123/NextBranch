// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { createDeparturesHandler } from "@/app/api/departures/route";
import { createJourneyHandler } from "@/app/api/journey/route";
import { catalogue } from "@/lib/catalogue";
import { departureFeeds } from "@/lib/catalogue/capability";
import { bundledTopology } from "@/lib/northern/bundledTopology";
import { directDestinationIds } from "@/lib/northern/direct-destination-map";
import { createCoordinatedTflClient, getLineArrivalsFeed } from "./client";
import { READER_WAIT_MS } from "./coordinated-cache";
import {
  CLAIM_MS, COOLDOWN_FALLBACK_MS, FAILED_REFRESH_MS, QUOTA_WINDOW_MS, type CoordinationStore, type QuotaPolicy, type Traffic,
} from "./coordination";

const camden = "940GZZLUCTN";
const edgware = "940GZZLUEGW";
const startedAt = Date.parse("2026-11-16T12:00:00Z");
const at = (ms: number) => new Date(ms).toISOString();
const fixture = (id: string, atMs = startedAt, stop = camden, lineId = "northern") => ({
  id, vehicleId: id, naptanId: stop, lineId,
  destinationNaptanId: edgware, destinationName: "Edgware",
  expectedArrival: at(atMs + 180_000), timestamp: at(atMs - 1_000),
  platformName: "Northbound - Platform 1", direction: "outbound", towards: "Edgware",
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

/** Atomic in-process store for route replay with a controlled clock and faults. */
function replayStorage() {
  const claims = new Map<string, { token: string; expiresAt: number }>();
  const data = new Map<string, { value: string; fetchedAtMs: number }>();
  const failures = new Map<string, { traffic: Traffic; until: number }>();
  const attempts: { traffic: Traffic; time: number }[] = [];
  let previousPolicy: QuotaPolicy | undefined;
  let coolingUntil = 0;
  const state = {
    now: startedAt, brokenRead: false, brokenAdmission: false,
    slowPublish: undefined as Promise<void> | undefined,
    slowCooldown: undefined as Promise<void> | undefined,
    failedCooldownWrites: 0,
    cooldownWrites: [] as (string | undefined)[],
  };
  const recordedCooldowns = new Set<string>();
  const activeClaim = (key: string) => (claims.get(key)?.expiresAt ?? 0) > state.now && claims.get(key);
  const adapter = (): CoordinationStore => ({
    async read(key, policy, token, traffic, claim) {
      if (state.brokenRead) throw new Error("Simulated cache error");
      const record = data.get(key);
      const ageMs = record ? state.now - record.fetchedAtMs : 0;
      const entry = record && ageMs < policy.retainMs ? { ...record, ageMs } : undefined;
      if (entry && ageMs < policy.freshMs) return { state: "fresh", entry };
      if (activeClaim(key)) return { state: "waiting", entry };
      const failure = failures.get(key);
      if (failure && failure.until > state.now && (failure.traffic !== "background" || traffic === "background")) {
        return { state: "deferred", entry };
      }
      if (!claim) return { state: "missing", entry };
      claims.set(key, { token, expiresAt: state.now + CLAIM_MS });
      return { state: "owner", entry };
    },
    async finish(key, token, _policy, value, ageMs, failure) {
      if (value !== null && state.slowPublish) await state.slowPublish;
      const claim = activeClaim(key);
      if (!claim || claim.token !== token) return false;
      if (value !== null) {
        data.set(key, { value, fetchedAtMs: state.now - ageMs });
        failures.delete(key);
      } else if (failure) {
        failures.set(key, { traffic: failure, until: state.now + FAILED_REFRESH_MS });
      }
      claims.delete(key);
      return true;
    },
    async admit(policy, traffic, key, token) {
      if (state.brokenAdmission) throw new Error("Simulated quota error");
      const claim = activeClaim(key);
      if (!claim || claim.token !== token) return "claim";
      if (previousPolicy && JSON.stringify(previousPolicy) !== JSON.stringify(policy)) return "policy";
      previousPolicy = policy;
      if (state.now < coolingUntil) return "cooldown";
      const recent = attempts.filter(attempt => state.now - attempt.time < QUOTA_WINDOW_MS);
      if (recent.length >= policy.total) return "quota";
      if (traffic !== "other" && recent.filter(attempt => attempt.traffic !== "other").length >= policy.arrivals) return "quota";
      if (traffic === "background" && recent.filter(attempt => attempt.traffic === traffic).length >= policy.background) return "quota";
      attempts.push({ traffic, time: state.now });
      return "allowed";
    },
    async cooldown({ seconds, untilMs }, writeId) {
      state.cooldownWrites.push(writeId);
      if (state.slowCooldown) await state.slowCooldown;
      if (state.failedCooldownWrites > 0) {
        state.failedCooldownWrites--;
        throw new Error("Simulated cooldown write error");
      }
      if (writeId && recordedCooldowns.has(writeId)) return;
      const parsed = seconds !== undefined ? seconds * 1_000 : untilMs !== undefined ? untilMs - state.now : -1;
      coolingUntil = Math.max(coolingUntil, state.now + (parsed >= 0 ? parsed : COOLDOWN_FALLBACK_MS));
      if (writeId) recordedCooldowns.add(writeId);
    },
  });
  return { state, adapter };
}

function harness(
  respond: (url: URL) => Response | Promise<Response> = () => Response.json([]),
  outsideReserve = 0,
) {
  const { state, adapter } = replayStorage();
  const key = randomUUID();
  const counts: string[] = [];
  const held: Promise<void>[] = [];
  const keepAlive = (work: Promise<void>) => { held.push(work); };
  const fetcher: typeof fetch = async (source, init) => {
    const url = new URL(source.toString());
    counts.push(url.pathname);
    expect(init).toMatchObject({ cache: "no-store", redirect: "error" });
    expect(init).not.toHaveProperty("next");
    return respond(url);
  };
  function instance(reserve = outsideReserve) {
    const now = () => new Date(state.now);
    const client = createCoordinatedTflClient({ key, store: adapter(), fetcher, now: () => state.now, outsideReserve: reserve });
    const rateLimit = async () => ({ allowed: true });
    return {
      client,
      departures: createDeparturesHandler({
        lineArrivalsFeed: (line, stop, signal, opts) => client.getLineArrivalsFeed(line, stop, { ...opts, signal, keepAlive }),
        now, rateLimit,
      }),
      journeys: createJourneyHandler({
        arrivalsFeed: (stop, signal) => client.getLineArrivalsFeed("northern", stop, { signal }),
        routes: signal => client.getRoutes({ signal }),
        timetable: (from, to, signal) => client.getTimetable(from, to, { signal }),
        now, rateLimit, bundled: bundledTopology,
      }),
    };
  }
  return { state, counts, held, instance };
}

const departures = (station = camden, init?: RequestInit) => new Request(`http://local/api/departures?station=${station}`, init);
const journey = (from = camden, to = edgware, init?: RequestInit) => new Request(`http://local/api/journey?from=${from}&to=${to}`, init);
const exact = (stop = camden, line = "northern") => `/Line/${line}/Arrivals/${stop}`;
const background = { headers: { "X-NextBranch-Refresh": "background" } };

beforeEach(() => vi.spyOn(console, "info").mockImplementation(() => undefined));
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("coordinated public route replay with two independent clients", () => {
  it("shares exact feeds across aliases, physical platform views and the Northern journey", async () => {
    const captured = deferred<Response>();
    const { state, counts, instance } = harness(url => {
      const parts = url.pathname.split("/");
      if (url.pathname === exact()) return captured.promise;
      if (parts[3] === "Route") return Response.json(bundledTopology.topology);
      if (parts[3] === "Timetable") return Response.json({ lineId: "northern", timetable: { departureStopId: parts[4], routes: [] } });
      return Response.json([]);
    });
    const a = instance();
    const b = instance();
    const camdenStation = catalogue.stationsByAnyId.get(camden)!;
    const platform = camdenStation.platforms.find(p => p.platform_number === "1" && p.cardinal_direction === "Northbound")!;
    const first = a.departures(departures(camden));
    const platformBoard = b.departures(departures(camden));
    const travelling = b.journeys(journey(camden, edgware, { signal: new AbortController().signal }));
    await vi.waitFor(() => expect(counts).toHaveLength(4));
    expect(counts.filter(path => path === exact())).toHaveLength(1);
    expect(counts.filter(path => path === exact(edgware))).toHaveLength(1);
    captured.resolve(Response.json([fixture("train")]));
    const bodies = await Promise.all([first, platformBoard, travelling].map(async response => {
      expect((await response).status).toBe(200);
      return (await response).json();
    }));
    expect(bodies[0].platforms).toMatchObject([{ physicalPlatformId: platform.platform_id, departures: [{ expectedArrival: at(startedAt + 180_000), secondsToStation: 180 }] }]);
    expect(bodies[1].platforms).toEqual(bodies[0].platforms);
    expect(bodies[2]).toMatchObject({ observedAt: at(startedAt), predictionGeneratedAt: at(startedAt - 1_000), trains: [{ expectedArrival: at(startedAt + 180_000) }] });
    state.now += 8_000;
    const overlap = instance();
    const repeated = await (await overlap.departures(departures())).json();
    expect(repeated).toMatchObject({ observedAt: at(startedAt), generatedAt: at(state.now), newestPredictionGeneratedAt: at(startedAt - 1_000) });
    expect(repeated.platforms[0].departures[0].secondsToStation).toBe(172);
    expect(console.info).toHaveBeenCalledWith("tfl_snapshot_delivery", {
      route: "departures", snapshotAgeMs: 8_000, predictionAgeMs: 9_000,
    });
    const repeatedJourney = await (await a.journeys(journey())).json();
    expect(repeatedJourney.observedAt).toBe(at(startedAt));
    expect(counts).toHaveLength(4);

    const euston = "940GZZLUEUS";
    expect(catalogue.stationsByAnyId.get(euston)?.station_id).toBe("HUBEUS");
    const [hub, alias] = await Promise.all([a.departures(departures("HUBEUS")), overlap.departures(departures(euston))]);
    expect(hub.status).toBe(200);
    expect(alias.status).toBe(200);
    expect((await hub.json()).catalogue.feeds).toEqual((await alias.json()).catalogue.feeds);
    expect(counts.filter(path => path === exact(euston))).toHaveLength(1);
    expect(counts).toHaveLength(7);
  });

  it("settles a disconnected owner and waiter without cancelling or duplicating the shared fetch", async () => {
    const captured = deferred<Response>();
    const { counts, held, instance } = harness(() => captured.promise);
    const first = new AbortController();
    const second = new AbortController();
    const a = instance().departures(departures(camden, { signal: first.signal }));
    await vi.waitFor(() => expect(counts).toHaveLength(1));
    const b = instance().departures(departures(camden, { signal: second.signal }));
    const survivor = instance().departures(departures());
    first.abort();
    second.abort();
    expect((await a).status).toBe(503);
    expect((await b).status).toBe(503);
    let ownerSettled = false;
    void held[0]!.then(() => { ownerSettled = true; });
    await Promise.resolve();
    expect(ownerSettled).toBe(false);
    captured.resolve(Response.json([fixture("remaining")]));
    expect((await survivor).status).toBe(200);
    expect(ownerSettled).toBe(true);
    expect((await instance().departures(departures())).status).toBe(200);
    expect(counts).toHaveLength(1);
  });

  it("bounds waiting when the shared owner has not finished", async () => {
    const captured = deferred<Response>();
    const { counts, instance } = harness(() => captured.promise);
    const a = instance().departures(departures());
    await vi.waitFor(() => expect(counts).toHaveLength(1));
    const waitingAt = performance.now();
    const b = await instance().departures(departures());
    expect(b.status).toBe(503);
    expect(performance.now() - waitingAt).toBeLessThan(READER_WAIT_MS + 1_000);
    expect(counts).toHaveLength(1);
    captured.resolve(Response.json([]));
    expect((await a).status).toBe(200);
  });

  it("serves a stale widget snapshot at its cap and prioritizes a waiting foreground refresh", async () => {
    const { state, counts, instance } = harness(() => Response.json([fixture("train")]), 299);
    const a = instance(), b = instance();
    expect((await a.departures(departures(camden, background))).status).toBe(200);
    state.now += 11_000;
    const [widget, foreground] = await Promise.all([
      a.departures(departures(camden, background)),
      b.departures(departures()),
    ]);
    expect(widget.status).toBe(200);
    expect(foreground.status).toBe(200);
    expect(await widget.json()).toMatchObject({ observedAt: at(startedAt), catalogue: { feeds: [expect.objectContaining({ freshness: "stale" })] } });
    expect(await foreground.json()).toMatchObject({ observedAt: at(state.now), catalogue: { feeds: [expect.not.objectContaining({ freshness: "stale" })] } });
    expect(counts).toHaveLength(2);
  });

  it("fences a late publish after claim expiry and restart", async () => {
    const publication = deferred<void>();
    const { state, counts, instance } = harness(() => Response.json([fixture(`train-${counts.length}`, state.now)]));
    const a = instance();
    state.slowPublish = publication.promise;
    const late = a.departures(departures());
    await vi.waitFor(() => expect(counts).toHaveLength(1));
    state.now += CLAIM_MS + 1;
    state.slowPublish = undefined;
    const replacement = await (await instance().departures(departures())).json();
    expect(replacement.observedAt).toBe(at(state.now));
    publication.resolve();
    expect(await (await late).json()).toMatchObject({ observedAt: replacement.observedAt, platforms: replacement.platforms });
    expect(counts).toHaveLength(2);
  });

  it("never turns expired empty or departed fallback into a quiet platform and keeps good interchange feeds", async () => {
    let outage = false;
    const { state, counts, instance } = harness(url => {
      if (!outage) return Response.json(url.pathname === exact() ? [
        { ...fixture("departing"), expectedArrival: at(startedAt + 5_000) },
      ] : []);
      if (url.pathname.includes("/victoria/")) return Response.json([]);
      if (url.pathname.includes("/lioness/")) return Response.json([{ bad: true }]);
      return new Response(null, { status: 503 });
    });
    const a = instance(), b = instance();
    expect((await a.departures(departures())).status).toBe(200);
    const empty = await (await a.departures(departures(edgware))).json();
    expect(empty.catalogue.liveState).toBe("empty");
    outage = true;
    state.now += 11_000;
    for (const station of [camden, edgware]) {
      const response = await b.departures(departures(station));
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ catalogue: { liveState: "unavailable", feeds: [
        expect.objectContaining({ liveState: "unavailable", freshness: "stale", fetchedAt: at(startedAt) }),
      ] } });
    }
    const partial = await a.departures(departures("HUBEUS"));
    expect(partial.status).toBe(200);
    expect(await partial.json()).toMatchObject({ catalogue: { liveState: "partial", feeds: [
      expect.objectContaining({ lineId: "lioness", liveState: "unavailable" }),
      expect.objectContaining({ lineId: "northern", liveState: "unavailable" }),
      expect.objectContaining({ lineId: "victoria", liveState: "empty" }),
    ] } });
    expect(counts).toHaveLength(7);
  });

  it("rejects a successful response containing only the wrong exact feed", async () => {
    const { counts, instance } = harness(() => Response.json([fixture("wrong", startedAt, edgware)]));
    const response = await (await instance().departures(departures())).json();
    expect(response).toMatchObject({ error: "TFL_UNAVAILABLE", catalogue: { feeds: [
      { lineId: "northern", stopAreaId: camden, liveState: "unavailable" },
    ] } });
    expect(counts).toHaveLength(1);
  });

  it("fails closed on cache and limiter loss, can serve usable stale predictions, and bounds retention", async () => {
    const { state, counts, instance } = harness(() => Response.json([fixture("remaining")]));
    await instance().departures(departures());
    state.now += 11_000;
    state.brokenAdmission = true;
    const stale = await instance().departures(departures(camden, background));
    expect(stale.status).toBe(200);
    expect(await stale.json()).toMatchObject({ observedAt: at(startedAt), catalogue: { feeds: [
      expect.objectContaining({ freshness: "stale", liveState: "available", fetchedAt: at(startedAt) }),
    ] }, platforms: [{ departures: [{ expectedArrival: at(startedAt + 180_000), secondsToStation: 169 }] }] });
    state.brokenRead = true;
    expect((await instance().departures(departures())).status).toBe(503);
    state.brokenRead = false;
    state.now = startedAt + 90_000;
    expect((await instance().departures(departures())).status).toBe(503);
    expect(counts).toHaveLength(1);
  });

  it.each([
    ["10", 10_000], [null, 30_000], ["nonsense", 30_000], ["600", 600_000],
    [new Date(startedAt + 45_000).toUTCString(), 45_000],
  ])("uses a shared bounded fallback or the valid Retry-After value %s", async (header, delay) => {
    const { state, counts, instance } = harness(() => counts.length === 1
      ? new Response(null, { status: 429, headers: header ? { "Retry-After": header } : {} })
      : Response.json([]));
    expect((await instance().departures(departures())).status).toBe(503);
    state.now += delay - 1;
    expect((await instance().departures(departures(edgware))).status).toBe(503);
    expect(counts).toHaveLength(1);
    state.now += FAILED_REFRESH_MS + 1;
    expect((await instance().departures(departures(edgware))).status).toBe(200);
    expect(counts).toHaveLength(2);
  });

  it("keeps a late 429 write in the refresh lifetime and retries a transient failure once", async () => {
    vi.useFakeTimers();
    const late = deferred<Response>();
    const publication = deferred<void>();
    const { state, counts, held, instance } = harness(() => counts.length === 1 ? late.promise : Response.json([]));
    const caller = new AbortController();
    state.failedCooldownWrites = 1;
    state.slowCooldown = publication.promise;
    const first = instance().departures(departures(camden, { signal: caller.signal }));
    await vi.advanceTimersByTimeAsync(7_999);
    expect(counts).toHaveLength(1);
    late.resolve(new Response(null, { status: 429, headers: { "Retry-After": "25" } }));
    await vi.advanceTimersByTimeAsync(1);
    caller.abort();
    expect((await first).status).toBe(503);
    let ownerSettled = false;
    void held[0]!.then(() => { ownerSettled = true; });
    await Promise.resolve();
    expect(ownerSettled).toBe(false);
    expect(state.cooldownWrites).toHaveLength(1);

    expect((await instance().departures(departures(edgware))).status).toBe(503);
    expect(counts).toHaveLength(1);
    state.slowCooldown = undefined;
    publication.resolve();
    await held[0];
    expect(state.cooldownWrites).toEqual([expect.any(String), state.cooldownWrites[0]]);
    state.now += FAILED_REFRESH_MS;
    expect((await instance().departures(departures(edgware))).status).toBe(503);
    expect(counts).toHaveLength(1);
    state.now = startedAt + 25_000;
    expect((await instance().departures(departures(edgware))).status).toBe(200);
    expect(counts).toHaveLength(2);
  });

  it("bounds two stalled cooldown writes and defers other feeds within the process", async () => {
    vi.useFakeTimers();
    const blocked = deferred<void>();
    const { state, counts, instance } = harness(() => counts.length === 1
      ? new Response(null, { status: 429 })
      : Response.json([]));
    state.slowCooldown = blocked.promise;
    const first = instance().departures(departures());
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await first).status).toBe(503);
    expect(state.cooldownWrites).toEqual([expect.any(String), state.cooldownWrites[0]]);
    state.now += 10_000;
    expect((await instance().departures(departures(edgware))).status).toBe(503);
    expect(counts).toHaveLength(1);
    state.now = startedAt + COOLDOWN_FALLBACK_MS;
    expect((await instance().departures(departures(edgware))).status).toBe(200);
    expect(counts).toHaveLength(2);
  });

  it("times out an uncooperative upstream and recovers without publishing its late body", async () => {
    vi.useFakeTimers();
    const late = deferred<Response>();
    const { state, counts, instance } = harness(() => counts.length === 1 ? late.promise : Response.json([fixture("new")]));
    const first = instance().departures(departures());
    await vi.advanceTimersByTimeAsync(8_000);
    expect((await first).status).toBe(503);
    state.now += 8_000 + FAILED_REFRESH_MS;
    expect((await instance().departures(departures())).status).toBe(200);
    late.resolve(Response.json([]));
    const cached = await (await instance().departures(departures())).json();
    expect(cached.catalogue.liveState).toBe("available");
    expect(counts).toHaveLength(2);
  });

  it("enforces shared background, arrivals and outgoing limits and preserves them across restart", async () => {
    const { state, counts, instance } = harness(url => {
      const parts = url.pathname.split("/");
      if (parts[3] === "Route") return Response.json(bundledTopology.topology);
      if (parts[3] === "Timetable") return Response.json({ lineId: "northern", timetable: { departureStopId: parts[4], routes: [] } });
      return Response.json([]);
    });
    const a = instance(), b = instance();
    const singleStations = catalogue.stations.filter(station => departureFeeds(station).length === 1
      && departureFeeds(station)[0]?.lineId !== "northern");
    expect(singleStations.length).toBeGreaterThan(305);
    const getMany = (start: number, end: number, init?: RequestInit) => Promise.all(
      singleStations.slice(start, end).map((station, index) => (index % 2 ? a : b).departures(departures(station.station_id, init))),
    );
    const widgets = await getMany(0, 220, background);
    expect(widgets.filter(result => result.status === 200)).toHaveLength(200);
    expect(counts).toHaveLength(200);
    const foreground = await getMany(200, 320, { headers: { "X-NextBranch-Refresh": "elevated" } });
    expect(foreground.filter(result => result.status === 200)).toHaveLength(100);
    expect(counts).toHaveLength(300);
    const pairs = Object.entries(directDestinationIds).flatMap(([from, stops]) => stops.map(to => [from, to] as const)).slice(0, 112);
    await Promise.all(pairs.map(([from, to], index) => (index % 2 ? a : b).journeys(journey(from, to))));
    expect(counts.filter(path => path.includes("/Arrivals/"))).toHaveLength(300);
    expect(counts.filter(path => path.includes("/Route/"))).toHaveLength(1);
    expect(counts.filter(path => path.includes("/Timetable/"))).toHaveLength(99);
    expect(counts).toHaveLength(400);
    const replacement = instance();
    state.now += 60_999;
    expect((await replacement.departures(departures())).status).toBe(503);
    expect(counts).toHaveLength(400);
    state.now += 1 + FAILED_REFRESH_MS;
    expect((await replacement.departures(departures())).status).toBe(200);
    expect(counts).toHaveLength(401);
  }, 12_000);

  it("does not admit mismatched reservations, invalid journeys, or protected requests", async () => {
    const { counts, instance } = harness();
    await instance().departures(departures());
    expect((await instance(40).departures(departures(edgware))).status).toBe(503);
    const routes = instance();
    expect((await routes.journeys(journey("940GZZLUBNK", "940GZZLUCHX"))).status).toBe(400);
    expect((await routes.departures(departures("invalid", background))).status).toBe(400);
    const protectedGet = createDeparturesHandler({
      now: () => new Date(),
      lineArrivalsFeed: (line, stop, signal, opts) => routes.client.getLineArrivalsFeed(line, stop, { ...opts, signal }),
      rateLimit: async () => ({ allowed: false }),
    });
    expect((await protectedGet(departures(camden, background))).status).toBe(429);
    expect(counts).toHaveLength(1);
  });
});

it.each([undefined, "legacy"])("preserves the existing production credential in mode %s", async mode => {
  const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json([]));
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("TFL_API_KEY", mode ? "explicit-legacy-key" : "unconfigured-legacy-key");
  vi.stubEnv("NEXTBRANCH_TFL_COORDINATION", mode);
  await expect(getLineArrivalsFeed("northern", camden)).resolves.toMatchObject({ arrivals: [] });
  expect(new URL(String(fetcher.mock.calls[0]?.[0])).searchParams.get("app_key")).toBe(process.env.TFL_API_KEY);
});

it("fails closed for incomplete or equal coordinated credentials", async () => {
  const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json([]));
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("TFL_API_KEY", "legacy-key");
  vi.stubEnv("NEXTBRANCH_TFL_COORDINATION", undefined);
  vi.stubEnv("TFL_COORDINATION_REDIS_URL", "https://coordination.invalid");
  await expect(getLineArrivalsFeed("northern", camden)).rejects.toMatchObject({ code: "config" });
  vi.stubEnv("TFL_COORDINATED_API_KEY", "coordinated-key");
  vi.stubEnv("NEXTBRANCH_TFL_COORDINATION", "legacy");
  await expect(getLineArrivalsFeed("northern", camden)).rejects.toMatchObject({ code: "config" });
  vi.stubEnv("NEXTBRANCH_TFL_COORDINATION", "redis");
  await expect(getLineArrivalsFeed("northern", camden)).rejects.toMatchObject({ code: "config" });
  vi.stubEnv("TFL_COORDINATED_API_KEY", "legacy-key");
  vi.stubEnv("TFL_COORDINATION_REDIS_TOKEN", "synthetic-token");
  await expect(getLineArrivalsFeed("northern", camden)).rejects.toMatchObject({ code: "config" });
  expect(fetcher).not.toHaveBeenCalled();
});
