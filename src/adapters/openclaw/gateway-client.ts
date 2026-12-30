// A small client for OpenClaw's Gateway WebSocket protocol, version 4. It
// connects, signs the challenge, matches responses to requests and reconnects.
// It knows nothing about AAI turns.

import { signDevice } from "./device.ts";
import type { DeviceIdentity } from "./device.ts";

const PROTOCOL = 4;
const CLIENT = { id: "gateway-client", mode: "backend", version: "0.1.0", platform: "node" } as const;
const ROLE = "operator";
const SCOPES = ["operator.read", "operator.write"] as const;
// The agent asks questions in plain text instead of in a form nobody shows.
const CAPS = ["no-question-input", "chat-only-assistant-text"];

export type GatewayStatus = { state: "connecting" | "connected" | "closed" } | { state: "disconnected"; reason: string };

/** The Gateway answered a request with an error, so the outcome is known unless `reason` says otherwise. */
export class GatewayError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;
  readonly details: { [key: string]: unknown };

  constructor(error: unknown) {
    const { code, message, retryable, retryAfterMs, details } = record(error);
    super(typeof message === "string" ? message : "The Gateway returned an error.");
    this.name = "GatewayError";
    this.code = typeof code === "string" ? code : "UNKNOWN";
    this.retryable = retryable === true;
    this.retryAfterMs = typeof retryAfterMs === "number" ? retryAfterMs : undefined;
    this.details = record(details);
  }
}

/** The connection ended or timed out before an answer: the request may have run. */
export class NoResponseError extends Error {}

export interface GatewayClientOptions {
  url: string;
  /** The Gateway's shared secret, or a device token from an earlier pairing. */
  auth: { token?: string; password?: string };
  device?: DeviceIdentity;
  /** Called when the Gateway issues a device token. Store it as a secret and use it as `auth.token` later. */
  onDeviceToken?: (token: string) => void;
  requestTimeoutMs?: number;
  /** Longest wait between reconnects. */
  maxBackoffMs?: number;
  onConnected: () => void;
  onEvent: (event: string, payload: { [key: string]: unknown }) => void;
}

interface Waiting {
  resolve(payload: { [key: string]: unknown }): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export class GatewayClient {
  status: GatewayStatus = { state: "connecting" };
  readonly #options: GatewayClientOptions;
  readonly #waiting = new Map<string, Waiting>();
  #socket: WebSocket | undefined;
  #nextId = 0;
  #attempts = 0;
  #reconnect: ReturnType<typeof setTimeout> | undefined;

  constructor(options: GatewayClientOptions) {
    this.#options = options;
  }

  open(): void {
    if (this.status.state === "closed") return;
    this.status = { state: "connecting" };
    const socket = new WebSocket(this.#options.url);
    this.#socket = socket;
    let failure = "The Gateway cannot be reached.";
    let retryAfterMs: number | undefined;
    // A socket that never reaches hello must not hang forever.
    const handshake = setTimeout(() => socket.close(), this.#options.requestTimeoutMs ?? 30_000);

    socket.addEventListener("message", ({ data }) => {
      let frame: { [key: string]: unknown };
      try {
        frame = record(JSON.parse(String(data)));
      } catch {
        return;
      }
      if (frame.type === "res") return this.#settle(frame);
      if (frame.type !== "event" || typeof frame.event !== "string") return;
      if (frame.event !== "connect.challenge") return this.#options.onEvent(frame.event, record(frame.payload));
      this.#authenticate(socket, record(frame.payload)).then(
        () => {
          clearTimeout(handshake);
          if (this.#socket !== socket) return;
          this.#attempts = 0;
          this.status = { state: "connected" };
          this.#options.onConnected();
        },
        (error: unknown) => {
          if (error instanceof GatewayError) {
            failure = connectFailure(error);
            retryAfterMs = error.retryAfterMs;
          }
          socket.close();
        },
      );
    });
    // `close` follows `error`, so one handler covers both.
    socket.addEventListener("error", () => undefined);
    socket.addEventListener("close", () => {
      clearTimeout(handshake);
      if (this.#socket !== socket) return;
      this.#dropRequests();
      if (this.status.state === "closed") return;
      this.status = { state: "disconnected", reason: this.status.state === "connected" ? "The connection to the Gateway was lost." : failure };
      const backoff = Math.min(500 * 2 ** this.#attempts++, this.#options.maxBackoffMs ?? 30_000);
      this.#reconnect = setTimeout(() => this.open(), retryAfterMs ?? backoff);
    });
  }

  request(method: string, params: { [key: string]: unknown }): Promise<{ [key: string]: unknown }> {
    if (this.status.state !== "connected" || this.#socket === undefined) return Promise.reject(new NoResponseError("Not connected to the Gateway."));
    return this.#send(this.#socket, method, params);
  }

  close(): void {
    this.status = { state: "closed" };
    clearTimeout(this.#reconnect);
    this.#dropRequests();
    this.#socket?.close();
  }

  async #authenticate(socket: WebSocket, challenge: { [key: string]: unknown }): Promise<void> {
    const { nonce, ts } = challenge;
    if (typeof nonce !== "string" || typeof ts !== "number") throw new Error("Invalid challenge.");
    const { auth, device, onDeviceToken } = this.#options;
    const { id: clientId, mode: clientMode, platform } = CLIENT;
    const signed = device && (await signDevice(device, { clientId, clientMode, platform, role: ROLE, scopes: SCOPES, token: auth.token ?? "", signedAt: ts, nonce }));
    const hello = await this.#send(socket, "connect", {
      minProtocol: PROTOCOL,
      maxProtocol: PROTOCOL,
      client: CLIENT,
      role: ROLE,
      scopes: SCOPES,
      caps: CAPS,
      auth,
      ...(signed === undefined ? {} : { device: signed }),
    });
    const { deviceToken } = record(hello.auth);
    if (typeof deviceToken === "string") onDeviceToken?.(deviceToken);
  }

  #send(socket: WebSocket, method: string, params: { [key: string]: unknown }): Promise<{ [key: string]: unknown }> {
    return new Promise((resolve, reject) => {
      const id = String(++this.#nextId);
      const timer = setTimeout(() => {
        this.#waiting.delete(id);
        reject(new NoResponseError(`No answer to ${method}.`));
      }, this.#options.requestTimeoutMs ?? 30_000);
      this.#waiting.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ type: "req", id, method, params }));
    });
  }

  #settle(frame: { [key: string]: unknown }): void {
    const waiting = this.#waiting.get(String(frame.id));
    if (waiting === undefined) return;
    this.#waiting.delete(String(frame.id));
    clearTimeout(waiting.timer);
    if (frame.ok === true) waiting.resolve(record(frame.payload));
    else waiting.reject(new GatewayError(frame.error));
  }

  #dropRequests(): void {
    for (const { reject, timer } of this.#waiting.values()) {
      clearTimeout(timer);
      reject(new NoResponseError("The connection to the Gateway was lost."));
    }
    this.#waiting.clear();
  }
}

/** A message for people, with the next step when the Gateway's reason is known. */
function connectFailure(error: GatewayError): string {
  if (error.details.code === "PAIRING_REQUIRED") {
    const { requestId } = error.details;
    return `Approve this connection on the OpenClaw host: openclaw devices approve ${typeof requestId === "string" ? requestId : "<requestId>"}`;
  }
  return `The Gateway refused the connection: ${error.message}`;
}

export function record(value: unknown): { [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as { [key: string]: unknown }) : {};
}
