import type { DeparturesResponse } from "@/lib/departure-view";
import { lines } from "@/lib/catalogue/schema";
import { DEPARTED_GRACE, displayCountdown, londonTime, remainingSeconds } from "@/lib/northern/time";

type Props = { data: DeparturesResponse; now: number; stale: boolean };
const cleanDestination = (value: string | null) => value?.replace(/\s+via\s+.+$/i, "") || "Unknown destination";
const lineName = (id: string) => lines[id as keyof typeof lines]?.[0] ?? id;
const serviceList = new Intl.ListFormat("en-GB");

/** Renders a compact station board from already-validated, platform-grouped departures. */
export default function DepartureBoard({ data, now, stale }: Props) {
  const partial = data.catalogue?.liveState === "partial";
  const feeds = data.catalogue?.feeds ?? [];
  const unavailableLineIds = new Set(feeds.filter(feed => feed.liveState === "unavailable").map(feed => feed.lineId));
  const unavailableLines = [...unavailableLineIds].map(lineName);
  const mixedCoverage = feeds.some(feed => feed.liveState !== "unavailable" && unavailableLineIds.has(feed.lineId));
  const clock = new Date(now);
  const platforms = data.platforms.map((platform) => ({
    ...platform,
    departures: platform.departures
      .map((departure) => ({ departure, seconds: remainingSeconds(departure.expectedArrival, clock) }))
      .filter(({ seconds }) => seconds >= -DEPARTED_GRACE),
  })).filter((platform) => platform.departures.length > 0);
  return <>
    {partial && <p role="status" className="warning">
      {mixedCoverage ? "Some live departures are" : "Live departures"} temporarily unavailable for {unavailableLines.length ? serviceList.format(unavailableLines) : "some services"}.
    </p>}
    {platforms.length ? <div className={stale ? "departure-board stale" : "departure-board"}>
      {platforms.map((platform) => {
        const title = platform.platform
          ? `Platform ${platform.platform}${platform.direction ? ` · ${platform.direction}` : ""}`
          : `Platform unavailable${platform.direction ? ` · ${platform.direction}` : ""}`;
        return <section className="platform-section" key={JSON.stringify([platform.physicalPlatformId ?? null, platform.platform, platform.direction])}>
          <h2>{title}</h2>
          <ul className="departure-list" aria-label={`${title} departures`}>
            {platform.departures.map(({ departure, seconds }) => {
              const details = [departure.lineId ? lineName(departure.lineId) : null, departure.towards ? `Towards ${departure.towards}` : null].filter(Boolean).join(" · ");
              return <li className="departure-row" key={departure.id}>
                <strong>{cleanDestination(departure.destinationName)}</strong>
                <span className="departure-countdown">{displayCountdown(seconds)}</span>
                <span className="departure-time">{londonTime(departure.expectedArrival)}</span>
                {details && <span className="departure-towards">{details}</span>}
              </li>;
            })}
          </ul>
        </section>;
      })}
    </div> : <p className="empty">{partial ? "No current TfL departures are predicted for the available services." : "No current TfL departures are predicted."}</p>}
  </>;
}
