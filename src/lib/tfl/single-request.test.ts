// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import { createCoordinatedTflClient } from "./client";
import type { CoordinationStore } from "./coordination";

vi.mock("server-only", () => ({}));
const wire = vi.hoisted(() => ({
  requests: [] as string[], reply: "", handshakeMs: 0, opened: 0, closed: 0, bytes: 0,
  beforeHandshake: undefined as (() => void) | undefined,
}));
vi.mock("node:https", async importOriginal => {
  const https = await importOriginal<typeof import("node:https")>();
  const { Duplex } = await import("node:stream");
  class FixtureAgent extends https.Agent {
    createConnection() {
      let input = "";
      wire.opened++;
      const socket = new Duplex({
        read() {},
        write(chunk, _encoding, done) {
          wire.bytes += chunk.length;
          input += chunk;
          if (input.includes("\r\n\r\n")) {
            wire.requests.push(input);
            this.push(wire.requests.length === 1 ? wire.reply : "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n[]");
          }
          done();
        },
      });
      const handshake = setTimeout(() => {
        wire.beforeHandshake?.();
        socket.emit("secureConnect");
      }, wire.handshakeMs);
      socket.once("close", () => {
        wire.closed++;
        clearTimeout(handshake);
      });
      return socket;
    }
  }
  return {
    ...https,
    request(url: string, options: RequestOptions, callback: (response: IncomingMessage) => void) {
      // Exercise the real core HTTPS request and HTTP parser, replacing the
      // network socket only. Every complete raw request is counted at the peer.
      expect(options.agent).toBe(false);
      return https.request(url, { ...options, agent: new FixtureAgent() }, callback);
    },
  };
});

function client() {
  const store: CoordinationStore = {
    read: async () => ({ state: "owner" }),
    finish: async () => true,
    admit: vi.fn(async () => "allowed" as const),
    cooldown: async () => { throw new Error("Unexpected cooldown"); },
  };
  return { store, tfl: createCoordinatedTflClient({ key: "synthetic-tfl-key", store }) };
}

beforeEach(() => {
  wire.requests.length = 0;
  wire.handshakeMs = 0;
  wire.opened = 0;
  wire.closed = 0;
  wire.bytes = 0;
  wire.beforeHandshake = undefined;
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each([
  [421, "Misdirected Request", ""],
  [302, "Found", "Location: https://redirect.invalid/\r\n"],
])("spends one allowance and sends one core HTTPS request for %s", async (status, reason, extra) => {
  wire.reply = `HTTP/1.1 ${status} ${reason}\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`;
  const { tfl, store } = client();
  await expect(tfl.getLineArrivalsFeed("northern", "stop")).rejects.toMatchObject({
    code: "upstream", upstreamStatus: status,
  });
  expect(store.admit).toHaveBeenCalledTimes(1);
  expect(wire.requests).toHaveLength(1);
  expect(wire.requests[0]).toMatch(/^GET \/Line\/northern\/Arrivals\/stop\?/);
  expect(wire.requests[0]).toContain("Cache-Control: no-store");
});

it("parses a complete JSON response through the core transport", async () => {
  wire.reply = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n[]";
  const { tfl } = client();
  await expect(tfl.getLineArrivalsFeed("northern", "stop")).resolves.toMatchObject({ arrivals: [] });
  expect(wire.requests).toHaveLength(1);
});

it("applies the source deadline when a successful response never finishes its JSON body", async () => {
  vi.useFakeTimers();
  wire.reply = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n[";
  const { tfl } = client();
  const result = tfl.getLineArrivalsFeed("northern", "stop").catch(error => error);
  await vi.advanceTimersByTimeAsync(8_000);
  expect(await result).toMatchObject({ code: "upstream", message: "TfL request was interrupted" });
  expect(wire.requests).toHaveLength(1);
});


it.each([999, 1_406])("destroys a %i ms handshake without sending HTTP bytes or reclaiming the admission", async handshakeMs => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  wire.handshakeMs = handshakeMs;
  wire.reply = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n[]";
  const { tfl, store } = client();
  const outcome = tfl.getLineArrivalsFeed("northern", "stop").catch(error => error);
  await vi.advanceTimersByTimeAsync(998);
  expect(store.admit).toHaveBeenCalledTimes(1);
  expect(wire.opened).toBe(1);
  expect(wire.closed).toBe(0);
  expect(wire.bytes).toBe(0);
  await vi.advanceTimersByTimeAsync(handshakeMs - 998);
  expect(await outcome).toMatchObject({
    code: "upstream", message: "TfL reservation expired before sending",
  });
  expect(store.admit).toHaveBeenCalledTimes(1);
  expect(wire.closed).toBe(1);
  expect(wire.requests).toHaveLength(0);
  expect(wire.bytes).toBe(0);
  expect(console.info).not.toHaveBeenCalledWith("tfl_fetch_attempt", expect.anything());
  expect(console.info).toHaveBeenCalledWith("tfl_coordination", {
    operation: "arrivals", traffic: "arrivals", outcome: "reservation_expired",
  });
});

it("rechecks the monotonic deadline if the handshake event is handled before the expiry timer", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const clock = vi.spyOn(performance, "now");
  wire.handshakeMs = 25;
  wire.beforeHandshake = () => { clock.mockReturnValue(999); };
  const { tfl, store } = client();
  const outcome = tfl.getLineArrivalsFeed("northern", "stop").catch(error => error);
  await vi.advanceTimersByTimeAsync(25);
  expect(await outcome).toMatchObject({ message: "TfL reservation expired before sending" });
  expect(store.admit).toHaveBeenCalledTimes(1);
  expect(wire.closed).toBe(1);
  expect(wire.bytes).toBe(0);
});

it("sends exactly once after a handshake that completes within the reservation", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  wire.handshakeMs = 998;
  wire.reply = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n[]";
  const { tfl, store } = client();
  const outcome = tfl.getLineArrivalsFeed("northern", "stop");
  await vi.advanceTimersByTimeAsync(997);
  expect(store.admit).toHaveBeenCalledTimes(1);
  expect(wire.opened).toBe(1);
  expect(wire.bytes).toBe(0);
  expect(console.info).not.toHaveBeenCalledWith("tfl_fetch_attempt", expect.anything());
  await vi.advanceTimersByTimeAsync(2);
  expect(await outcome).toMatchObject({ arrivals: [] });
  expect(wire.requests).toHaveLength(1);
  expect(console.info).toHaveBeenCalledWith("tfl_fetch_attempt", { operation: "arrivals" });
});

it("applies the same reservation deadline before invoking an injected fetch", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const { store } = client();
  vi.mocked(store.admit).mockImplementationOnce(() => new Promise(resolve => {
    setTimeout(() => resolve("allowed"), 999);
  }));
  const fetcher = vi.fn<typeof fetch>();
  const tfl = createCoordinatedTflClient({ key: "synthetic-tfl-key", store, fetcher });
  const outcome = tfl.getLineArrivalsFeed("northern", "stop").catch(error => error);
  await vi.advanceTimersByTimeAsync(999);
  expect(await outcome).toMatchObject({
    code: "upstream", message: "TfL reservation expired before sending",
  });
  expect(store.admit).toHaveBeenCalledTimes(1);
  expect(fetcher).not.toHaveBeenCalled();
  expect(console.info).not.toHaveBeenCalledWith("tfl_fetch_attempt", expect.anything());
});
