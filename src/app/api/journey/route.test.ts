import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { createJourneyHandler } from "./route";
import { TflError } from "@/lib/tfl/client";
import { bundledTopology } from "@/lib/northern/bundledTopology";
import { arrivalSchema, timetableSchema } from "@/lib/northern/schemas";
afterEach(() => vi.unstubAllEnvs());
const now = new Date("2026-09-16T12:00:00.000Z");
const table = timetableSchema.parse({
  lineId: "northern",
  timetable: { departureStopId: "940GZZLUCTN", routes: [] },
});
const base = {
  routes: async () => bundledTopology.topology,
  timetable: async () => table,
  now: () => now,
  // Keep the fallback capture coherent with this suite's fixed prediction clock.
  bundled: { ...bundledTopology, capturedAt: "2026-09-15T21:53:00.000Z" },
};
const request = (from: string | null, to: string | null) =>
  new Request(
    `http://local/api/journey${from && to ? `?from=${from}&to=${to}` : ""}`,
  );
describe("journey API", () => {
  // Break: scalar conversion hides repeated endpoints or silently accepts extra keys.
  it.each([
    ["repeated from with a valid final value", "from=unknown&from=940GZZLUCTN&to=940GZZLUEGW"],
    ["repeated from with an unknown final value", "from=940GZZLUCTN&from=unknown&to=940GZZLUEGW"],
    ["repeated to with a valid final value", "from=940GZZLUCTN&to=unknown&to=940GZZLUEGW"],
    ["repeated to with an unknown final value", "from=940GZZLUCTN&to=940GZZLUEGW&to=unknown"],
    ["identical repeated from", "from=940GZZLUCTN&from=940GZZLUCTN&to=940GZZLUEGW"],
    ["identical repeated to", "from=940GZZLUCTN&to=940GZZLUEGW&to=940GZZLUEGW"],
    ["both endpoints repeated", "from=940GZZLUCTN&from=940GZZLUCTN&to=940GZZLUEGW&to=940GZZLUEGW"],
    ["unexpected key", "from=940GZZLUCTN&to=940GZZLUEGW&debug=1"],
    ["unexpected empty key", "from=940GZZLUCTN&to=940GZZLUEGW&=1"],
    ["missing endpoints", ""],
    ["missing from", "to=940GZZLUEGW"],
    ["missing to", "from=940GZZLUCTN"],
    ["empty from", "from=&to=940GZZLUEGW"],
    ["empty to", "from=940GZZLUCTN&to="],
    ["both endpoints empty", "from=&to="],
    ["unknown from", "from=unknown&to=940GZZLUEGW"],
    ["unknown to", "from=940GZZLUCTN&to=unknown"],
    ["equal endpoints", "from=940GZZLUCTN&to=940GZZLUCTN"],
  ])("rejects %s before downstream requests", async (_description, query) => {
    const arrivals = vi.fn(async () => []);
    const routes = vi.fn(base.routes);
    const timetable = vi.fn(base.timetable);
    const get = createJourneyHandler({ ...base, arrivals, routes, timetable });
    const result = await get(new Request(`http://local/api/journey?${query}`));
    expect(result.status).toBe(400);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(await result.json()).toEqual({ error: "INVALID_JOURNEY" });
    expect(routes).not.toHaveBeenCalled();
    expect(arrivals).not.toHaveBeenCalled();
    expect(timetable).not.toHaveBeenCalled();
  });
  // Break: a hosting-level limiter denies a request but the public boundary still
  // starts topology, arrival, or timetable work instead of returning retry guidance.
  it.each([
    "from=940GZZLUCTN&to=940GZZLUEGW",
    "from=unknown&from=940GZZLUCTN&to=940GZZLUEGW",
  ])("returns the public rate-limit contract before validating or fetching a journey for %s", async (query) => {
    const arrivals = vi.fn();
    const routes = vi.fn();
    const timetable = vi.fn();
    const get = createJourneyHandler({
      ...base,
      arrivals,
      routes,
      timetable,
      rateLimit: async () => ({ allowed: false }),
    });
    const result = await get(new Request(`http://local/api/journey?${query}`));
    expect(result.status).toBe(429);
    expect(result.headers.get("Retry-After")).toBe("30");
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(await result.json()).toEqual({ error: "RATE_LIMITED", retryAfterSeconds: 30 });
    expect(arrivals).not.toHaveBeenCalled();
    expect(routes).not.toHaveBeenCalled();
    expect(timetable).not.toHaveBeenCalled();
  });
  it("rejects equal, unknown, and indirect pairs before TfL", async () => {
    const arrivals = vi.fn();
    const timetable = vi.fn();
    const routes = vi.fn(base.routes);
    const get = createJourneyHandler({ ...base, arrivals, routes, timetable });
    for (const pair of [
      ["940GZZLUCTN", "940GZZLUCTN"],
      ["unknown", "940GZZLUEGW"],
      ["940GZZLUBNK", "940GZZLUCHX"],
    ] as const) {
      expect((await get(request(pair[0], pair[1]))).status).toBe(400);
    }
    expect(routes).not.toHaveBeenCalled();
    expect(arrivals).not.toHaveBeenCalled();
    expect(timetable).not.toHaveBeenCalled();
  });
  it("keeps a valid empty origin as no-store 200", async () => {
    const arrivals = vi.fn(async () => []);
    const routes = vi.fn(base.routes);
    const timetable = vi.fn(base.timetable);
    const get = createJourneyHandler({ ...base, arrivals, routes, timetable });
    const response = await get(request("940GZZLUCTN", "940GZZLUEGW"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    expect(body.trains).toEqual([]);
    expect(body).toHaveProperty("minutesSaved", null);
    expect(body.journey).toEqual({ from: "940GZZLUCTN", to: "940GZZLUEGW" });
    expect(routes).toHaveBeenCalledTimes(1);
    expect(arrivals.mock.calls).toEqual([["940GZZLUCTN"], ["940GZZLUEGW"]]);
    expect(timetable).toHaveBeenCalledExactlyOnceWith("940GZZLUCTN", "940GZZLUEGW", expect.any(AbortSignal));
  });
  it("maps a malformed origin arrivals payload to the public 503 response", async () => {
    const get = createJourneyHandler({
      ...base,
      arrivals: async () => {
        throw new TflError("upstream", "TfL arrivals payload invalid");
      },
    });
    const result = await get(request("940GZZLUCTN", "940GZZLUEGW"));
    expect(result.status).toBe(503);
    expect(await result.json()).toEqual({ error: "TFL_UNAVAILABLE" });
  });
  it("maps configuration failure to 500 and keeps no-store on failures", async () => {
    const get = createJourneyHandler({
      ...base,
      arrivals: async () => { throw new TflError("config", "missing"); },
    });
    const result = await get(request("940GZZLUCTN", "940GZZLUEGW"));
    expect(result.status).toBe(500);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
  });
  it("degrades destination and timetable failures without inventing live ETA", async () => {
    const origin = arrivalSchema.parse({
      id: "origin", vehicleId: "vehicle-1", naptanId: "940GZZLUCTN", lineId: "northern",
      destinationNaptanId: "940GZZLUEGW", expectedArrival: "2026-09-16T12:10:00.000Z",
      timestamp: "2026-09-16T11:59:00.000Z", towards: "Edgware via Charing Cross",
    });
    const destination = arrivalSchema.parse({ ...origin, id: "destination", naptanId: "940GZZLUEGW" });
    const destinationFailure = createJourneyHandler({
      ...base,
      arrivals: async (station) => { if (station === "940GZZLUEGW") throw Error("down"); return [origin]; },
      timetable: async () => table,
    });
    const estimateBody = await (await destinationFailure(request("940GZZLUCTN", "940GZZLUEGW"))).json();
    expect(estimateBody.trains[0]?.evidence).toBe("unavailable");

    const timetableFailure = createJourneyHandler({
      ...base,
      arrivals: async (station) => station === "940GZZLUEGW" ? [destination] : [origin],
      timetable: async () => { throw Error("down"); },
    });
    const liveUnavailableBody = await (await timetableFailure(request("940GZZLUCTN", "940GZZLUEGW"))).json();
    expect(liveUnavailableBody.trains[0]?.evidence).toBe("unavailable");
  });
  it("filters injected origin and destination snapshots by requested station", async () => {
    const origin = arrivalSchema.parse({
      id: "origin",
      vehicleId: "vehicle-1",
      naptanId: "940GZZLUCTN",
      lineId: "northern",
      destinationNaptanId: "940GZZLUEGW",
      expectedArrival: "2026-09-16T12:10:00.000Z",
      timestamp: "2026-09-16T11:59:00.000Z",
      towards: "Edgware via Charing Cross",
    });
    const wrongOrigin = arrivalSchema.parse({
      ...origin,
      id: "wrong-origin",
      naptanId: "940GZZLUBNK",
    });
    const wrongDestination = arrivalSchema.parse({
      ...origin,
      id: "wrong-destination",
      naptanId: "940GZZLUSKW",
      expectedArrival: "2026-09-16T12:20:00.000Z",
    });
    const get = createJourneyHandler({
      ...base,
      arrivals: async (station) =>
        station === "940GZZLUCTN"
          ? [wrongOrigin, origin]
          : [wrongDestination],
    });

    const body = await (await get(request("940GZZLUCTN", "940GZZLUEGW"))).json();
    expect(body.trains).toHaveLength(1);
    expect(body.trains[0].id).toBe("origin");
    expect(body.trains[0].evidence).toBe("unavailable");
  });
  it("uses fresh bundled topology when live topology is empty or malformed", async () => {
    const arrivals = vi.fn().mockResolvedValue([]);
    const get = createJourneyHandler({
      ...base,
      arrivals,
      routes: async () => [],
    });
    expect((await get(request("940GZZLUCTN", "940GZZLUEGW"))).status).toBe(200);
    expect(arrivals).toHaveBeenCalled();

    const unavailable = createJourneyHandler({
      ...base,
      arrivals: async () => [],
      routes: async () => [{ nope: true }] as never,
      bundled: { ...bundledTopology, capturedAt: "2020-01-01T00:00:00.000Z" },
    });
    expect((await unavailable(request("940GZZLUCTN", "940GZZLUEGW"))).status).toBe(503);
    for (const capturedAt of ["not-a-date", "2026-09-17T12:00:00.000Z"]) {
      const futureOrInvalid = createJourneyHandler({
        ...base,
        arrivals: async () => [],
        routes: async () => [],
        bundled: { ...bundledTopology, capturedAt },
      });
      expect(
        (await futureOrInvalid(request("940GZZLUCTN", "940GZZLUEGW"))).status,
      ).toBe(503);
    }
  });
  // Break: a rejected or unusable live topology falls back safely but emits a
  // misleading success diagnostic, hiding why the bundled topology was used.
  it("records the normalized live-topology failure when bundled topology is used", async () => {
    const diagnostic = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const get = createJourneyHandler({
      ...base,
      arrivals: async () => [],
      routes: async () => { throw new TflError("topology", "secret upstream URL"); },
    });

    expect((await get(request("940GZZLUCTN", "940GZZLUEGW"))).status).toBe(200);
    expect(diagnostic).toHaveBeenCalledWith("tfl_diagnostic", expect.objectContaining({
      operation: "journey_topology", errorCategory: "topology", topologyFallbackUsed: true,
    }));
    diagnostic.mockRestore();
  });
  it("does not use a timetable for a different departure station", async () => {
    const origin = arrivalSchema.parse({
      id: "origin",
      vehicleId: "vehicle-1",
      naptanId: "940GZZLUCTN",
      lineId: "northern",
      destinationNaptanId: "940GZZLUEGW",
      expectedArrival: "2026-09-16T12:10:00.000Z",
      timestamp: "2026-09-16T11:59:00.000Z",
      towards: "Edgware via Charing Cross",
    });
    const destination = arrivalSchema.parse({
      ...origin,
      id: "destination",
      naptanId: "940GZZLUEGW",
      expectedArrival: "2026-09-16T12:32:00.000Z",
    });
    const mismatchedTable = timetableSchema.parse({
      lineId: "northern",
      timetable: {
        departureStopId: "940GZZLUBNK",
        routes: [
          {
            schedules: [
              {
                name: "Monday - Thursday",
                knownJourneys: [{ hour: 13, minute: 10, intervalId: "a" }],
              },
            ],
            stationIntervals: [
              { id: "a", intervals: [{ stopId: "940GZZLUEGW", timeToArrival: 22 }] },
            ],
          },
        ],
      },
    });
    const get = createJourneyHandler({
      ...base,
      arrivals: async (station) =>
        station === "940GZZLUCTN" ? [origin] : [destination],
      timetable: async () => mismatchedTable,
    });
    const body = await (await get(request("940GZZLUCTN", "940GZZLUEGW"))).json();
    expect(body.trains[0]).toMatchObject({
      evidence: "unavailable",
      destinationArrival: null,
    });
  });
  it("caps suitable response at eight", async () => {
    const arrivals = async (id: string) =>
      id === "940GZZLUCTN"
        ? Array.from({ length: 9 }, (_, index) =>
            arrivalSchema.parse({
              id: String(index),
              vehicleId: String(index),
              naptanId: id,
              lineId: "northern",
              destinationNaptanId: "940GZZLUEGW",
              expectedArrival: `2026-09-16T12:0${index}:00.000Z`,
              timestamp: "2026-09-16T11:59:30.000Z",
              towards: "Edgware via Charing Cross",
            }),
          )
        : [];
    const body = await (
      await createJourneyHandler({
        ...base,
        arrivals,
        routes: async () => [
          {
            lineId: "northern",
            direction: "outbound",
            stopPointSequences: [],
            orderedLineRoutes: [
              {
                name: "test via Charing Cross",
                naptanIds: ["940GZZLUMDN", "940GZZLUCTN", "940GZZLUCHX", "940GZZLUEGW"],
              },
            ],
          },
        ],
      })(request("940GZZLUCTN", "940GZZLUEGW"))
    ).json();
    expect(body.trains).toHaveLength(8);
    expect(body.additionalSuitableCount).toBe(1);
  });
  it("retains the fastest train when it is ninth in origin order", async () => {
    const from = "940GZZLUCTN";
    const to = "940GZZLUEGW";
    const origin = (index: number) =>
      arrivalSchema.parse({
        id: String(index),
        vehicleId: `vehicle-${index}`,
        naptanId: from,
        lineId: "northern",
        destinationNaptanId: to,
        expectedArrival: `2026-09-16T12:${String(index).padStart(2, "0")}:00.000Z`,
        timestamp: "2026-09-16T11:59:30.000Z",
        towards: "Edgware via Charing Cross",
      });
    const destination = (index: number) =>
      arrivalSchema.parse({
        ...origin(index),
        id: `destination-${index}`,
        naptanId: to,
        expectedArrival: `2026-09-16T12:${String(index === 8 ? 9 : index + 10).padStart(2, "0")}:00.000Z`,
      });
    const table = timetableSchema.parse({
      lineId: "northern",
      timetable: {
        departureStopId: from,
        routes: [
          {
            schedules: [
              {
                name: "Monday - Sunday",
                knownJourneys: [{ hour: 13, minute: 0, intervalId: "0" }],
              },
            ],
            stationIntervals: [
              { id: "0", intervals: [{ stopId: to, timeToArrival: 1 }] },
            ],
          },
        ],
      },
    });
    const body = await (
      await createJourneyHandler({
        ...base,
        timetable: async () => table,
        arrivals: async (station) =>
          station === from
            ? Array.from({ length: 9 }, (_, index) => origin(index))
            : Array.from({ length: 9 }, (_, index) => destination(index)),
        routes: async () => [
          {
            lineId: "northern",
            direction: "outbound",
            stopPointSequences: [],
            orderedLineRoutes: [
              {
                name: "test via Charing Cross",
                naptanIds: [from, "940GZZLUCHX", to],
              },
            ],
          },
        ],
      })(request(from, to))
    ).json();
    expect(body.trains).toHaveLength(8);
    expect(body.trains.map((train: { id: string }) => train.id)).toEqual([
      "0",
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "8",
    ]);
    expect(body.nextTrainId).toBe("0");
    expect(body.fastestTrainId).toBe("8");
    expect(body.additionalSuitableCount).toBe(1);
  });
});

// Break: unsafe production defaults or a failed provider begin upstream work.
describe("production protection boundary", () => {
  it.each([undefined, "", "unsupported"])("returns no-store 503 for missing/invalid configuration %s", async value => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXTBRANCH_API_PROTECTION", value);
    const arrivals = vi.fn(async () => []);
    const routes = vi.fn(base.routes);
    const timetable = vi.fn(base.timetable);
    const get = createJourneyHandler({ ...base, arrivals, routes, timetable });
    const result = await get(request("940GZZLUCTN", "940GZZLUEGW"));
    expect(result.status).toBe(503);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(await result.json()).toEqual({ error: "PROTECTION_UNAVAILABLE" });
    expect(arrivals).not.toHaveBeenCalled();
    expect(routes).not.toHaveBeenCalled();
    expect(timetable).not.toHaveBeenCalled();
  });

  it.each(["vercel-waf", "netlify-edge"])("allows configured %s traffic", async value => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXTBRANCH_API_PROTECTION", value);
    const arrivals = vi.fn(async () => []);
    const routes = vi.fn(base.routes);
    const timetable = vi.fn(base.timetable);
    const get = createJourneyHandler({ ...base, arrivals, routes, timetable });
    expect((await get(request("940GZZLUCTN", "940GZZLUEGW"))).status).toBe(200);
    expect(arrivals).toHaveBeenCalled();
  });

  it.each(["unavailable", "rejected", "thrown", "denied"])("suppresses upstream for %s provider then recovers", async failure => {
    const arrivals = vi.fn(async () => []);
    const routes = vi.fn(base.routes);
    const timetable = vi.fn(base.timetable);
    let recovered = false;
    const rateLimit = () => {
      if (recovered) return { allowed: true };
      if (failure === "rejected") return Promise.reject(new Error("provider offline"));
      if (failure === "thrown") throw new Error("provider offline");
      if (failure === "unavailable") return undefined as unknown as { allowed: boolean };
      return { allowed: false };
    };
    const get = createJourneyHandler({ ...base, arrivals, routes, timetable, rateLimit });
    const result = await get(request("940GZZLUCTN", "940GZZLUEGW"));
    expect(result.status).toBe(failure === "denied" ? 429 : 503);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    if (failure === "denied") expect(result.headers.get("Retry-After")).toBe("30");
    else expect(await result.json()).toEqual({ error: "PROTECTION_UNAVAILABLE" });
    expect(arrivals).not.toHaveBeenCalled();
    expect(routes).not.toHaveBeenCalled();
    expect(timetable).not.toHaveBeenCalled();
    recovered = true;
    expect((await get(request("940GZZLUCTN", "940GZZLUEGW"))).status).toBe(200);
    expect(arrivals).toHaveBeenCalled();
  });
});
