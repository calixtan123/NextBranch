import "server-only";

import { request } from "node:https";
import { interrupted, TflError } from "./errors";

type TflResponse = Pick<Response, "ok" | "status" | "json"> & {
  headers: Pick<Headers, "get">;
};

export class ReservationExpired extends TflError {
  constructor() {
    super("upstream", "TfL reservation expired before sending");
  }
}

export function checkSendDeadline(signal: AbortSignal, sendBy: number) {
  signal.throwIfAborted();
  if (performance.now() >= sendBy) throw new ReservationExpired();
}

/** Node's core client sends once, after a fresh TLS handshake, with no retries. */
export function requestTflOnce(
  url: string, signal: AbortSignal, sendBy: number, onSend: () => void,
): Promise<TflResponse> {
  return new Promise((resolve, reject) => {
    checkSendDeadline(signal, sendBy);
    const outgoing = request(url, {
      method: "GET",
      agent: false,
      headers: { Accept: "application/json", "Accept-Encoding": "identity", "Cache-Control": "no-store" },
      signal,
    }, incoming => {
      const status = incoming.statusCode ?? 0;
      const ok = status >= 200 && status < 300;
      incoming.once("error", reject);
      if (!ok) incoming.destroy();
      resolve({
        ok,
        status,
        headers: {
          get(name) {
            const value = incoming.headers[name.toLowerCase()];
            return typeof value === "string" ? value : null;
          },
        },
        async json() {
          incoming.setEncoding("utf8");
          let body = "";
          for await (const chunk of incoming) body += chunk;
          return JSON.parse(body);
        },
      });
    });
    let removeHandshakeListener: (() => void) | undefined;
    const expiry = setTimeout(
      () => outgoing.destroy(new ReservationExpired()),
      Math.max(0, Math.ceil(sendBy - performance.now())),
    );
    const clearSendWait = () => {
      clearTimeout(expiry);
      removeHandshakeListener?.();
    };
    outgoing.once("error", error => {
      clearSendWait();
      reject(error);
    });
    outgoing.once("close", clearSendWait);
    outgoing.once("socket", socket => {
      // With agent:false this is a fresh socket. Ending the request earlier
      // would let Node queue HTTP headers while DNS, TCP or TLS are still pending.
      const send = () => {
        clearSendWait();
        if (outgoing.destroyed) return;
        try {
          checkSendDeadline(signal, sendBy);
        } catch (error) {
          outgoing.destroy(error instanceof Error ? error : interrupted());
          return;
        }
        outgoing.end();
        onSend();
      };
      removeHandshakeListener = () => { socket.removeListener("secureConnect", send); };
      socket.once("secureConnect", send);
    });
  });
}
