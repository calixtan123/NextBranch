/** Serves line-specific verified rail departures and offline passenger-platform metadata. */
import { after, NextResponse } from "next/server";
import { groupDepartures, type Departure } from "@/lib/departure-view";
import { catalogue } from "@/lib/catalogue";
import { byId } from "@/lib/northern/stations";
import { catalogueMetadata, departureFeeds, physicalPlatformForTrain } from "@/lib/catalogue/capability";
import { normalizeRailPredictions, type RailDeparture } from "@/lib/rail/departures";
import type { Arrival } from "@/lib/northern/schemas";
import { getRouteArrivalsFeed, newestPredictionTime, TflError, type ArrivalReadOptions, type ArrivalsFeed } from "@/lib/tfl/client";
import { recordTflDelivery } from "@/lib/tfl/diagnostics";
import { checkRateLimit, type RateLimitAdapter } from "@/lib/rate-limit-server";
import { RATE_LIMIT_RESPONSE, RATE_LIMIT_RETRY_AFTER_SECONDS } from "@/lib/rate-limit-contract";

export const dynamic = "force-dynamic";
export type DeparturesDependencies = {
  arrivals?: (station: string) => Promise<Arrival[]>;
  lineArrivals?: (lineId: string, stopAreaId: string) => Promise<Arrival[]>;
  lineArrivalsFeed?: (lineId: string, stopAreaId: string, signal?: AbortSignal, options?: Omit<ArrivalReadOptions, "signal">) => Promise<ArrivalsFeed>;
  now: () => Date;
  rateLimit?: RateLimitAdapter;
};
const live: DeparturesDependencies = {
  lineArrivalsFeed: (line, stop, signal, options) =>
    getRouteArrivalsFeed(line, stop, { ...options, signal, keepAlive: work => after(() => work) }),
  now: () => new Date(),
};
const headers = { "Cache-Control": "no-store" };
const response = (body: object, status = 200, additionalHeaders: Record<string, string> = {}) => NextResponse.json(body, { status, headers: { ...headers, ...additionalHeaders } });

function requestedStation(request: Request): string | null {
  const params = new URL(request.url).searchParams;
  const values = params.getAll("station");
  if (params.size !== 1 || values.length !== 1) return null;
  const station = values[0];
  return station && catalogue.stationsByAnyId.has(station) ? station : null;
}

function toDeparture(train: RailDeparture, physicalPlatformId: string | null): Departure {
  return {
    id: train.id,
    lineId: train.lineId,
    physicalPlatformId,
    destinationName: train.destinationName,
    expectedArrival: train.expectedArrival,
    secondsToStation: train.secondsToOrigin,
    platform: train.platformConfirmed ? train.platform : null,
    direction: train.direction,
    towards: train.towards,
  };
}

/**
 * Creates a no-store response handler with injectable feed transport and clock.
 *
 * Parameters
 * ----------
 * deps : DeparturesDependencies, optional
 *     Existing server transport and request dependencies.
 *
 * Returns
 * -------
 * function
 *     Compatible departures handler with additive catalogue metadata.
 */
export function createDeparturesHandler(deps: DeparturesDependencies = live) {
  return async (request: Request): Promise<NextResponse> => {
    const decision = await checkRateLimit(request, deps.rateLimit);
    if (!decision) return response({ error: "PROTECTION_UNAVAILABLE" }, 503);
    if (!decision.allowed)
      return response(RATE_LIMIT_RESPONSE, 429, { "Retry-After": String(RATE_LIMIT_RETRY_AFTER_SECONDS) });
    const stationId = requestedStation(request);
    if (!stationId) return response({ error: "INVALID_STATION" }, 400);
    const station = catalogue.stationsByAnyId.get(stationId);
    if (!station) return response({ error: "INVALID_STATION" }, 400);
    const feeds = departureFeeds(station);
    const priority = request.headers.get("X-NextBranch-Refresh") === "background" ? "background" : "foreground";
    const results = await Promise.allSettled(feeds.map(async feed => {
      if (deps.lineArrivalsFeed) return deps.lineArrivalsFeed(feed.lineId, feed.stopAreaId, request.signal, { priority });
      if (!deps.lineArrivals && !deps.arrivals) return getRouteArrivalsFeed(feed.lineId, feed.stopAreaId, { signal: request.signal, priority });
      const arrivals = await (deps.lineArrivals
        ? deps.lineArrivals(feed.lineId, feed.stopAreaId)
        : deps.arrivals!(feed.stopAreaId));
      // Legacy injected transports expose only records, so timestamp completion.
      return { arrivals, fetchedAt: deps.now().toISOString() };
    }));
    const now = deps.now();
    const exactRecords = results.map((result, index) => result.status === "fulfilled"
      ? result.value.arrivals.filter(arrival => arrival.lineId === feeds[index]!.lineId && arrival.naptanId === feeds[index]!.stopAreaId)
      : []);
    const currentByFeed = exactRecords.map((records, index) => {
      const result = results[index];
      const stale = result?.status === "fulfilled" && result.value.freshness === "stale";
      // Older snapshots can display a future predicted arrival, never a quiet board.
      const upcoming = stale ? records.filter(record => Date.parse(record.expectedArrival) > now.getTime()) : records;
      return normalizeRailPredictions(upcoming, now);
    });
    const current = currentByFeed.flat();
    const states = results.map((result, index) => {
      const stale = result.status === "fulfilled" && result.value.freshness === "stale";
      const available = currentByFeed[index]!.length > 0;
      return {
        ...feeds[index]!,
        ...(result.status === "fulfilled" ? { fetchedAt: result.value.fetchedAt } : {}),
        liveState: available ? "available" as const
          : result.status === "rejected" || stale ? "unavailable" as const : "empty" as const,
        ...(stale || (!available && exactRecords[index]!.length) ? { freshness: "stale" as const } : {}),
      };
    });
    const unavailable = states.filter(state => state.liveState === "unavailable").length;
    if (feeds.length && unavailable === feeds.length) {
      const configuration = results.some(result => result.status === "rejected" && result.reason instanceof TflError && result.reason.code === "config");
      return response(
        { error: configuration ? "CONFIGURATION_ERROR" : "TFL_UNAVAILABLE", catalogue: { ...catalogueMetadata(station, "unavailable"), feeds: states } },
        configuration ? 500 : 503,
      );
    }
    const newestPredictionGeneratedAt = newestPredictionTime(exactRecords.flat());
    const fetchedTimes = results.flatMap(result => result.status === "fulfilled" ? [Date.parse(result.value.fetchedAt)] : []);
    const observedAt = fetchedTimes.length ? Math.min(...fetchedTimes) : now.getTime();
    const generatedAt = deps.now();
    if (fetchedTimes.length) recordTflDelivery("departures", generatedAt.getTime(), observedAt, newestPredictionGeneratedAt);
    return response({
      station: { id: stationId, name: byId.get(stationId)?.name ?? station.station_name },
      catalogue: { ...catalogueMetadata(station, !feeds.length ? "unverified" : unavailable ? "partial"
        : current.length ? "available" : "empty"), feeds: states },
      observedAt: new Date(observedAt).toISOString(),
      generatedAt: generatedAt.toISOString(),
      newestPredictionGeneratedAt,
      refreshAfterSeconds: 30,
      platforms: groupDepartures(current.map(train => {
        const physicalPlatformId = physicalPlatformForTrain(station, train);
        const platform = station.platforms.find(candidate => candidate.platform_id === physicalPlatformId);
        // Published direction is display metadata only after exact physical matching.
        return toDeparture({ ...train, direction: platform?.cardinal_direction || train.direction }, physicalPlatformId);
      })),
    });
  };
}

export const GET = createDeparturesHandler();
