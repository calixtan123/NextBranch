/** Server-only TfL transport, bounded requests, and validated upstream payloads. */
import "server-only";

import { randomUUID } from "node:crypto";
import {
  parseArrivals,
  timetableSchema,
  topologySchema,
  type Arrival,
  type Timetable,
  type Topology,
} from "@/lib/northern/schemas";
import { createCoordinatedCache, ARRIVAL_POLICY, type SharedReadOptions } from "./coordinated-cache";
import {
  ADMISSION_SEND_MS,
  COOLDOWN_FALLBACK_MS,
  createRedisCoordination,
  keyFingerprint,
  quotaPolicy,
  RESERVATION_SEND_MS,
  type Admission,
  type CooldownDelay,
  type CoordinationStore,
  type Traffic,
} from "./coordination";
import { recordServerDiagnostic, recordTflCoordination, recordTflFetchAttempt, type DiagnosticOperation } from "./diagnostics";
import { interrupted, TflError, unavailable } from "./errors";
import { checkSendDeadline, requestTflOnce, ReservationExpired } from "./single-request";

export { TflError } from "./errors";

const BASE_URL = "https://api.tfl.gov.uk";
const TOPOLOGY_REVALIDATE_SECONDS = 43_200;
// The browser has a 20-second overall budget. A journey may first fetch topology,
// then arrivals/timetable in parallel: two sequential eight-second stages leave
// room for processing and delivering the response within that browser budget.
const TFL_REQUEST_TIMEOUT_MS = 8_000;
// Ten seconds keeps repeated boards within the same short source snapshot.
const ARRIVALS_CACHE_TTL_MS = 10_000;
const ARRIVALS_CACHE_CAPACITY = 256;

/** Validated feed data with its original successful fetch-completion time. */
export type ArrivalsFeed = { arrivals: Arrival[]; fetchedAt: string; freshness?: "stale" };
export type ArrivalReadOptions = SharedReadOptions & { priority?: "foreground" | "background" };

type Attempt = {
  authorize: () => Promise<void>;
  onRateLimit: (retryAfter: string | null) => Promise<void>;
  onReservationExpired: () => void;
};
type Transport = { key: string; fetcher?: typeof fetch; attempt: Attempt };

const inFlightArrivals = new Map<string, Promise<ArrivalsFeed>>();
const completedArrivals = new Map<string, ArrivalsFeed>();
const localCooldowns = new Map<string, { pending: number; untilMs: number }>();

/** Fetch a complete payload before the deadline or caller cancellation. */
async function get(
  path: string,
  operation: DiagnosticOperation,
  cache: "live" | "topology" = "topology",
  callerSignal?: AbortSignal,
  transport?: Transport,
): Promise<unknown> {
  const key = transport?.key ?? process.env.TFL_API_KEY;
  if (!key) throw new TflError("config", "TfL configuration is unavailable");

  const separator = path.includes("?") ? "&" : "?";
  const url = `${BASE_URL}${path}${separator}app_key=${encodeURIComponent(key)}`;
  const deadline = new AbortController();
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, deadline.signal])
    : deadline.signal;
  // An owned timer can be cleared on completion; AbortSignal.timeout cannot.
  const timer = setTimeout(() => deadline.abort(), TFL_REQUEST_TIMEOUT_MS);
  let onAbort: (() => void) | undefined;
  let cooldown: Promise<void> | undefined;
  try {
    signal.throwIfAborted();
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    // Settle independently of transport cooperation, including body reads.
    // Promise.race also observes late transport rejection after cancellation.
    const payload = (async () => {
      signal.throwIfAborted();
      const sendBy = transport ? performance.now() + RESERVATION_SEND_MS : Infinity;
      if (transport) await transport.attempt.authorize();
      const onSend = () => recordTflFetchAttempt(operation);
      let response;
      if (transport && !transport.fetcher) {
        response = await requestTflOnce(url, signal, sendBy, onSend);
      } else {
        const options = {
          ...(cache === "topology" && !transport
            ? { next: { revalidate: TOPOLOGY_REVALIDATE_SECONDS } }
            : { cache: "no-store" as const }),
          redirect: "error" as const,
          signal,
        };
        checkSendDeadline(signal, sendBy);
        const pending = (transport?.fetcher ?? fetch)(url, options);
        onSend();
        response = await pending;
      }
      signal.throwIfAborted();
      if (!response.ok) {
        if (response.status === 429 && transport) {
          cooldown = transport.attempt.onRateLimit(response.headers.get("Retry-After"));
        }
        throw new TflError("upstream", `TfL upstream status ${response.status}`, response.status);
      }
      return response.json();
    })();
    return await Promise.race([payload, aborted]);
  } catch (error) {
    if (error instanceof ReservationExpired) transport?.attempt.onReservationExpired();
    const normalized = signal.aborted || ((error instanceof DOMException || error instanceof Error) && ["AbortError", "TimeoutError"].includes(error.name))
      ? interrupted()
      : error;
    throw normalized;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
    // Hold the owner for a 429 already observed, independently of its HTTP deadline.
    if (cooldown) await cooldown;
  }
}

/** Records the complete fetch-and-validation outcome without retaining raw data. */
async function diagnose<T>(operation: DiagnosticOperation, work: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  let error: unknown;
  try {
    return await work();
  } catch (caught) {
    error = caught;
    throw caught;
  } finally {
    recordServerDiagnostic({ operation, durationMs: Date.now() - startedAt, error });
  }
}

async function fetchArrivals(lineId: string, id: string, signal?: AbortSignal, transport?: Transport): Promise<Arrival[]> {
  return diagnose("arrivals", async () => {
    try {
      const arrivals = parseArrivals(
        await get(`/Line/${encodeURIComponent(lineId)}/Arrivals/${encodeURIComponent(id)}`, "arrivals", "live", signal, transport),
      );
      const exact = arrivals.filter(arrival => arrival.naptanId === id && arrival.lineId === lineId);
      if (arrivals.length && !exact.length) {
        throw new TflError("upstream", "TfL arrivals did not match the requested feed");
      }
      return exact;
    } catch (error) {
      if (error instanceof TflError) throw error;
      throw new TflError("upstream", "TfL arrivals payload invalid");
    }
  });
}

export async function getArrivals(id: string, signal?: AbortSignal): Promise<Arrival[]> {
  return getLineArrivals("northern", id, signal);
}

export async function getLineArrivals(lineId: string, id: string, signal?: AbortSignal): Promise<Arrival[]> {
  return (await getLineArrivalsFeed(lineId, id, signal)).arrivals;
}

/** Copies the flat validated schema so callers cannot mutate shared cache data. */
function copyFeed(feed: ArrivalsFeed): ArrivalsFeed {
  return { fetchedAt: feed.fetchedAt, arrivals: feed.arrivals.map(arrival => ({ ...arrival })) };
}

/** Stores only successful, uncancelled work and evicts by completion insertion order. */
async function fetchArrivalsFeed(key: string, lineId: string, id: string, signal?: AbortSignal): Promise<ArrivalsFeed> {
  const arrivals = await fetchArrivals(lineId, id, signal);
  if (signal?.aborted) throw new TflError("upstream", "TfL request was interrupted");
  const feed = { arrivals, fetchedAt: new Date().toISOString() };
  // Refreshing an existing key gives the new success its own insertion position.
  completedArrivals.delete(key);
  completedArrivals.set(key, feed);
  if (completedArrivals.size > ARRIVALS_CACHE_CAPACITY) {
    const oldest = completedArrivals.keys().next().value;
    if (oldest !== undefined) completedArrivals.delete(oldest);
  }
  return feed;
}

/** Uncoordinated cache retained for local development and explicit legacy beta deployments. */
async function legacyLineArrivalsFeed(lineId: string, id: string, signal?: AbortSignal): Promise<ArrivalsFeed> {
  if (signal?.aborted) throw new TflError("upstream", "TfL request was interrupted");
  const key = JSON.stringify([keyFingerprint(process.env.TFL_API_KEY ?? ""), lineId, id]);
  const cached = completedArrivals.get(key);
  if (cached && Date.now() - Date.parse(cached.fetchedAt) < ARRIVALS_CACHE_TTL_MS) return copyFeed(cached);
  completedArrivals.delete(key);
  if (signal) return copyFeed(await fetchArrivalsFeed(key, lineId, id, signal));
  let request = inFlightArrivals.get(key);
  if (!request) {
    request = fetchArrivalsFeed(key, lineId, id);
    inFlightArrivals.set(key, request);
    const pending = request;
    request.then(
      () => { if (inFlightArrivals.get(key) === pending) inFlightArrivals.delete(key); },
      () => { if (inFlightArrivals.get(key) === pending) inFlightArrivals.delete(key); },
    );
  }
  return copyFeed(await request);
}

async function fetchRoutes(signal?: AbortSignal, transport?: Transport): Promise<Topology[]> {
  return diagnose("topology", async () => {
    try {
      const raw = await get("/Line/northern/Route/Sequence/all", "topology", "topology", signal, transport);
      const values = Array.isArray(raw) ? raw : [raw];
      const topology = values.map(value => topologySchema.parse(value));
      if (transport && !topology.some(value => value.orderedLineRoutes.length)) {
        throw new TflError("topology", "TfL route topology was unusable");
      }
      return topology;
    } catch (error) {
      if (error instanceof TflError) throw error;
      throw new TflError("topology", "TfL route payload invalid");
    }
  });
}

async function fetchTimetable(
  from: string,
  to: string,
  signal?: AbortSignal,
  transport?: Transport,
): Promise<Timetable> {
  return diagnose("timetable", async () => {
    try {
      const timetable = timetableSchema.parse(
        await get(
          `/Line/northern/Timetable/${encodeURIComponent(from)}/to/${encodeURIComponent(to)}`,
          "timetable",
          "topology",
          signal,
          transport,
        ),
      );
      if (timetable.timetable.departureStopId !== from)
        throw new TflError(
          "timetable",
          "TfL timetable departure stop does not match the request",
        );
      return timetable;
    } catch (error) {
      if (error instanceof TflError) throw error;
      throw new TflError("timetable", "TfL timetable payload invalid");
    }
  });
}


function retryDelay(value: string | null): CooldownDelay {
  const text = value?.trim();
  if (!text) return {};
  if (/^\d+$/.test(text)) {
    const seconds = Number(text);
    return Number.isSafeInteger(seconds * 1_000) && seconds * 1_000 < 8_000_000_000_000_000
      ? { seconds } : {};
  }
  // Require an HTTP-date, so malformed numeric strings never become dates.
  if (!/^(?:[A-Z]{3}, \d{2} [A-Z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT|[A-Z]+, \d{2}-[A-Z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT|[A-Z]{3} [A-Z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/i.test(text)) return {};
  const untilMs = Date.parse(text);
  return Number.isFinite(untilMs) ? { untilMs } : {};
}

/** Keep retries bounded even when an injected store fails to settle. */
async function writeCooldown(store: CoordinationStore, delay: CooldownDelay, writeId: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(unavailable()), ADMISSION_SEND_MS);
    });
    await Promise.race([store.cooldown(delay, writeId), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function createCoordinatedTflClient({
  key, store, outsideReserve = 0, fetcher, now = Date.now,
}: {
  key: string;
  store: CoordinationStore;
  outsideReserve?: number;
  fetcher?: typeof fetch;
  now?: () => number;
}) {
  if (!key) throw new TflError("config", "TfL configuration is unavailable");
  const quota = quotaPolicy(outsideReserve);
  const load = createCoordinatedCache(store, now);
  const auxiliaryPolicy = { freshMs: TOPOLOGY_REVALIDATE_SECONDS * 1_000, retainMs: TOPOLOGY_REVALIDATE_SECONDS * 1_000 };

  const keyId = keyFingerprint(key);
  function locallyCooling(): boolean {
    const cooling = localCooldowns.get(keyId);
    if (!cooling) return false;
    if (cooling.pending || cooling.untilMs > now()) return true;
    localCooldowns.delete(keyId);
    return false;
  }

  async function persistCooldown(value: string | null, operation: DiagnosticOperation, traffic: Traffic) {
    const delay = retryDelay(value);
    const observedAt = now();
    const duration = delay.seconds !== undefined
      ? delay.seconds * 1_000
      : (delay.untilMs ?? -1) - observedAt;
    const untilMs = observedAt + (duration < 0 ? COOLDOWN_FALLBACK_MS : duration);
    const current = localCooldowns.get(keyId) ?? { pending: 0, untilMs: 0 };
    localCooldowns.set(keyId, current);
    current.pending++;
    const writeId = randomUUID();
    try {
      for (const attempt of [1, 2]) {
        try {
          await writeCooldown(store, delay, writeId);
          recordTflCoordination(operation, traffic, "cooldown");
          return;
        } catch {
          recordTflCoordination(operation, traffic, "store_unavailable");
          if (attempt === 2) current.untilMs = Math.max(current.untilMs, untilMs);
        }
      }
    } finally {
      current.pending--;
      if (!current.pending && current.untilMs <= now()) localCooldowns.delete(keyId);
    }
  }

  function read<T>(
    identity: string[], operation: DiagnosticOperation, traffic: Traffic, options: SharedReadOptions,
    source: (transport: Transport) => Promise<T>,
  ) {
    const cacheKey = JSON.stringify(identity);
    return load({
      key: cacheKey, policy: operation === "arrivals" ? ARRIVAL_POLICY : auxiliaryPolicy,
      operation, traffic, options, source: (token) => source({
        key, fetcher, attempt: {
          authorize: async () => {
            if (locallyCooling()) {
              recordTflCoordination(operation, traffic, "cooldown");
              throw unavailable();
            }
            let outcome: Admission;
            try {
              outcome = await store.admit(quota, traffic, cacheKey, token);
            } catch {
              recordTflCoordination(operation, traffic, "store_unavailable");
              throw unavailable();
            }
            if (outcome === "allowed" && locallyCooling()) outcome = "cooldown";
            if (outcome === "allowed") return;
            recordTflCoordination(operation, traffic, outcome);
            throw unavailable();
          },
          onRateLimit: value => persistCooldown(value, operation, traffic),
          onReservationExpired: () => recordTflCoordination(operation, traffic, "reservation_expired"),
        },
      }),
    });
  }

  return {
    async getLineArrivalsFeed(lineId: string, id: string, options: ArrivalReadOptions = {}): Promise<ArrivalsFeed> {
      const priority = options.priority === "background" ? "background" : "arrivals";
      const { data, ...meta } = await read(["arrivals", lineId, id], "arrivals", priority, options,
        transport => fetchArrivals(lineId, id, undefined, transport));
      return { arrivals: data, ...meta };
    },
    async getRoutes(options: SharedReadOptions = {}): Promise<Topology[]> {
      return (await read(["topology"], "topology", "other", options,
        transport => fetchRoutes(undefined, transport))).data;
    },
    async getTimetable(from: string, to: string, options: SharedReadOptions = {}): Promise<Timetable> {
      return (await read(["timetable", from, to], "timetable", "other", options,
        transport => fetchTimetable(from, to, undefined, transport))).data;
    },
  };
}

/** Deployment settings stay entirely on the server. The old credential preserves the migration path. */
function configuredClient() {
  const configurationError = () => new TflError("config", "TfL configuration is unavailable");
  const mode = process.env.NEXTBRANCH_TFL_COORDINATION;
  const key = process.env.TFL_COORDINATED_API_KEY;
  const url = process.env.TFL_COORDINATION_REDIS_URL;
  const token = process.env.TFL_COORDINATION_REDIS_TOKEN;
  const reserve = process.env.TFL_COORDINATION_OUTSIDE_RESERVE;
  if (mode === "redis") {
    if (!key || key === process.env.TFL_API_KEY || !url || !token || (reserve && !/^\d+$/.test(reserve))) {
      throw configurationError();
    }
    try {
      return createCoordinatedTflClient({
        key, outsideReserve: reserve ? Number(reserve) : 0,
        store: createRedisCoordination({ key, url, token }),
      });
    } catch {
      throw configurationError();
    }
  }
  if (key || url || token || reserve || (mode && mode !== "legacy")) throw configurationError();
  return null;
}

export async function getLineArrivalsFeed(
  lineId: string, id: string, signal?: AbortSignal, options: Omit<ArrivalReadOptions, "signal"> = {},
): Promise<ArrivalsFeed> {
  const coordinated = configuredClient();
  return coordinated
    ? coordinated.getLineArrivalsFeed(lineId, id, { ...options, signal })
    : legacyLineArrivalsFeed(lineId, id, signal);
}

export async function getRouteArrivalsFeed(lineId: string, id: string, options: ArrivalReadOptions): Promise<ArrivalsFeed> {
  const coordinated = configuredClient();
  return coordinated
    ? coordinated.getLineArrivalsFeed(lineId, id, options)
    : legacyLineArrivalsFeed(lineId, id);
}

export function newestPredictionTime(arrivals: readonly Arrival[]): string | null {
  let newest = -Infinity;
  for (const arrival of arrivals) {
    if (arrival.timestamp) newest = Math.max(newest, Date.parse(arrival.timestamp));
  }
  return Number.isFinite(newest) ? new Date(newest).toISOString() : null;
}

export async function getRoutes(signal?: AbortSignal, options: Omit<SharedReadOptions, "signal"> = {}): Promise<Topology[]> {
  const coordinated = configuredClient();
  return coordinated ? coordinated.getRoutes({ ...options, signal }) : fetchRoutes(signal);
}

export async function getTimetable(
  from: string, to: string, signal?: AbortSignal, options: Omit<SharedReadOptions, "signal"> = {},
): Promise<Timetable> {
  const coordinated = configuredClient();
  return coordinated ? coordinated.getTimetable(from, to, { ...options, signal }) : fetchTimetable(from, to, signal);
}
