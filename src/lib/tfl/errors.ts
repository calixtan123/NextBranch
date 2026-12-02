/** Classifies safe, public failures without including credential-bearing URLs. */
export class TflError extends Error {
  constructor(
    public readonly code: "config" | "upstream" | "topology" | "timetable",
    message: string,
    public readonly upstreamStatus?: number,
  ) {
    super(message);
    this.name = "TflError";
  }
}

export const interrupted = () => new TflError("upstream", "TfL request was interrupted");
export const unavailable = () => new TflError("upstream", "TfL coordination unavailable");
