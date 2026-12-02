import "server-only";

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { CacheEntry, CachePolicy, CoordinationStore, Traffic } from "./coordination";
import { recordTflCoordination, type DiagnosticOperation } from "./diagnostics";
import { interrupted, unavailable } from "./errors";

export const ARRIVAL_POLICY = { freshMs: 10_000, retainMs: 90_000 };
export const READER_WAIT_MS = 2_500;
const READER_POLL_MS = 250;

export type SharedReadOptions = {
  signal?: AbortSignal;
  keepAlive?: (work: Promise<void>) => void;
};
export type Snapshot<T> = { data: T; fetchedAt: string; freshness?: "stale" };

async function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  let onAbort: (() => void) | undefined;
  try {
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(interrupted());
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    return await Promise.race([work, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function readSnapshot<T>(entry: CacheEntry, stale: boolean): Snapshot<T> {
  const snapshot = JSON.parse(entry.value) as Snapshot<T>;
  return { data: snapshot.data, fetchedAt: snapshot.fetchedAt, ...(stale ? { freshness: "stale" } : {}) };
}

export function createCoordinatedCache(store: CoordinationStore, now: () => number) {
  return async function load<T>({
    key, policy, operation, traffic, source, options,
  }: {
    key: string;
    policy: CachePolicy;
    operation: DiagnosticOperation;
    traffic: Traffic;
    source: (token: string) => Promise<T>;
    options: SharedReadOptions;
  }): Promise<Snapshot<T>> {
    if (options.signal?.aborted) throw interrupted();
    const token = randomUUID();

    function fallback(entry: CacheEntry | undefined, monotonicRead: number, failure: Error = unavailable()) {
      const ageMs = entry ? entry.ageMs + performance.now() - monotonicRead : null;
      if (entry && ageMs !== null && ageMs < policy.retainMs) {
        recordTflCoordination(operation, traffic, "stale", ageMs);
        return readSnapshot<T>(entry, true);
      }
      recordTflCoordination(operation, traffic, "unavailable");
      throw failure;
    }

    async function safelyRead(claim: boolean) {
      try {
        return await store.read(key, policy, token, traffic, claim);
      } catch {
        recordTflCoordination(operation, traffic, "store_unavailable");
        throw unavailable();
      }
    }

    async function refresh(old: CacheEntry | undefined, monotonicRead: number) {
      try {
        const data = await source(token);
        const fetched = performance.now();
        const snapshot: Snapshot<T> = { data, fetchedAt: new Date(now()).toISOString() };
        const value = JSON.stringify(snapshot);
        const published = await store.finish(key, token, policy, value, Math.ceil(performance.now() - fetched), null);
        if (published) {
          recordTflCoordination(operation, traffic, "refreshed", performance.now() - fetched);
          return snapshot;
        }
        const replacement = await safelyRead(false);
        if (replacement.state === "fresh" && replacement.entry) {
          recordTflCoordination(operation, traffic, "cache_hit", replacement.entry.ageMs);
          return readSnapshot<T>(replacement.entry, false);
        }
        return fallback(replacement.entry, performance.now());
      } catch (error) {
        // A rejected background refresh must not suppress a foreground refresh.
        try {
          await store.finish(key, token, policy, null, 0, traffic);
        } catch {
          recordTflCoordination(operation, traffic, "store_unavailable");
        }
        return fallback(old, monotonicRead, error instanceof Error ? error : unavailable());
      }
    }

    const work = (async () => {
      let monotonicRead = performance.now();
      const read = await safelyRead(true);
      if (read.state === "owner") return refresh(read.entry, monotonicRead);
      if (read.state === "fresh" && read.entry) {
        recordTflCoordination(operation, traffic, "cache_hit", read.entry.ageMs);
        return readSnapshot<T>(read.entry, false);
      }

      let lastEntry = read.entry;
      if (read.state === "waiting" && !(traffic === "background" && lastEntry)) {
        recordTflCoordination(operation, traffic, "waiting");
        const waitSignal = AbortSignal.timeout(READER_WAIT_MS);
        const signal = options.signal ? AbortSignal.any([options.signal, waitSignal]) : waitSignal;
        try {
          while (!signal.aborted) {
            await sleep(READER_POLL_MS, undefined, { signal });
            const nextRead = performance.now();
            let next = await untilAborted(safelyRead(false), signal);
            if (next.state === "missing" && traffic !== "background" && !signal.aborted) {
              // A foreground reader may take over after a background denial or an
              // expired lease. Once requested, finish ownership even if it disconnects.
              next = await safelyRead(true);
              if (next.state === "owner") return refresh(next.entry, nextRead);
            }
            if (next.state === "fresh" && next.entry) {
              recordTflCoordination(operation, traffic, "cache_hit", next.entry.ageMs);
              return readSnapshot<T>(next.entry, false);
            }
            if (next.entry) {
              lastEntry = next.entry;
              monotonicRead = nextRead;
            }
            if (next.state !== "waiting") break;
          }
        } catch {
          if (options.signal?.aborted) throw interrupted();
        }
      }
      recordTflCoordination(operation, traffic, "deferred");
      return fallback(lastEntry, monotonicRead);
    })();

    options.keepAlive?.(work.then(() => undefined, () => undefined));
    return untilAborted(work, options.signal);
  };
}
