// A fake OpenClaw Gateway. Its frames follow what OpenClaw 2026.12.24 sent when
// test/live/openclaw.live.ts ran against it, including the parts that surprise:
// a second message joins the running reply unless it is queued as a follow-up,
// and sending a known id again answers "in_flight" or "ok".

import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import { mailbox } from "./util.ts";

interface Run {
  runId: string;
  sessionKey: string;
  text: string;
  state: "running" | "done";
  reply?: { text: string; stopReason: string };
  interrupted?: boolean;
}

export class FakeGateway {
  readonly runs = new Map<string, Run>();
  readonly requests: { method: string; params: Record<string, unknown> }[] = [];
  readonly #started = mailbox<Run>();
  readonly #sockets = new Set<WebSocket>();
  #server: WebSocketServer | undefined;
  #port = 0;
  /** Errors to give to the next `chat.send` calls. */
  readonly refusals: object[] = [];
  /** Takes the next message but drops the connection instead of answering. */
  dropNextAnswer = false;

  get url(): string {
    return `ws://127.0.0.1:${this.#port}`;
  }

  async listen(): Promise<this> {
    const server = new WebSocketServer({ host: "127.0.0.1", port: this.#port });
    this.#server = server;
    server.on("connection", (socket) => {
      this.#sockets.add(socket);
      socket.on("close", () => this.#sockets.delete(socket));
      socket.on("message", (data) => this.#handle(socket, JSON.parse(String(data))));
      send(socket, { type: "event", event: "connect.challenge", payload: { nonce: "nonce", ts: 1 } });
    });
    await new Promise((resolve) => server.once("listening", resolve));
    this.#port = (server.address() as AddressInfo).port;
    return this;
  }

  /** Cuts every connection. Runs go on. With `crash`, running ones die without an answer. */
  async stop({ crash = false } = {}): Promise<void> {
    if (crash) for (const run of this.runs.values()) run.state = "done";
    for (const socket of this.#sockets) socket.terminate();
    await new Promise((resolve) => this.#server!.close(resolve));
  }

  nextRun(): Promise<Run> {
    return this.#started.next();
  }

  delta(run: Run, text: string): void {
    this.#broadcast({ runId: run.runId, sessionKey: run.sessionKey, seq: 1, state: "delta", deltaText: text, message: assistant(text) });
  }

  answer(run: Run, text: string, { silent = false } = {}): void {
    if (run.state === "done") return;
    run.state = "done";
    run.reply = { text, stopReason: "stop" };
    this.#broadcast({ runId: run.runId, sessionKey: run.sessionKey, seq: 2, state: "final", ...(silent ? {} : { message: assistant(text) }) });
  }

  /** What a restarted Gateway does: the old run is over, and a new one answers in its place. */
  resume(run: Run, text: string): void {
    run.state = "done";
    run.interrupted = true;
    run.reply = { text, stopReason: "stop" };
    this.#broadcast({ runId: "resumed-run", sessionKey: run.sessionKey, seq: 2, state: "final", message: assistant(text) });
  }

  /** What a Gateway says of a running reply when it shuts down, or when someone stops it there. */
  abort(run: Run): void {
    run.state = "done";
    run.interrupted = true;
    this.#broadcast({ runId: run.runId, sessionKey: run.sessionKey, seq: 2, state: "aborted" });
  }

  fail(run: Run, errorMessage: string): void {
    run.state = "done";
    this.#broadcast({ runId: run.runId, sessionKey: run.sessionKey, seq: 2, state: "error", errorMessage });
  }

  #handle(socket: WebSocket, frame: { id: string; method: string; params: Record<string, unknown> }): void {
    const { id, method, params } = frame;
    this.requests.push({ method, params });
    const ok = (payload: object) => send(socket, { type: "res", id, ok: true, payload });
    const refuse = (error: object) => send(socket, { type: "res", id, ok: false, error });
    const running = (sessionKey: unknown) => [...this.runs.values()].filter((run) => run.sessionKey === sessionKey && run.state === "running");
    switch (method) {
      case "connect":
        return ok({ type: "hello-ok", protocol: 4, auth: { role: "operator", scopes: params.scopes, deviceToken: "device-token" } });
      case "sessions.messages.subscribe":
        return ok({ subscribed: true, key: params.key });
      case "chat.send": {
        const refusal = this.refusals.shift();
        if (refusal !== undefined) return refuse(refusal);
        const runId = String(params.idempotencyKey);
        const known = this.runs.get(runId);
        if (known !== undefined) {
          if (known.text !== params.message) return refuse({ code: "INVALID_REQUEST", message: "Different input.", details: { reason: "chat-request-conflict" } });
          return ok({ runId, status: known.state === "running" ? "in_flight" : "ok" });
        }
        const run: Run = { runId, sessionKey: String(params.sessionKey), text: String(params.message), state: "running" };
        const joins = running(run.sessionKey).length > 0 && params.queueMode !== "followup";
        if (joins) run.state = "done";
        this.runs.set(runId, run);
        this.#started.push(run);
        if (this.dropNextAnswer) {
          this.dropNextAnswer = false;
          return socket.terminate();
        }
        ok({ runId, status: "started" });
        if (joins) this.#broadcast({ runId, sessionKey: run.sessionKey, seq: 1, state: "final" });
        return;
      }
      case "chat.history": {
        const messages = [...this.runs.values()]
          .filter((run) => run.sessionKey === params.sessionKey)
          .flatMap((run) => [
            { role: "user", content: run.text, idempotencyKey: `${run.runId}:user` },
            ...(run.interrupted === true ? [{ role: "assistant", content: [], stopReason: "aborted", __openclaw: { runId: run.runId } }] : []),
            ...(run.reply === undefined ? [] : [{ ...assistant(run.reply.text), stopReason: run.reply.stopReason, __openclaw: { runId: run.interrupted === true ? "resumed-run" : run.runId } }]),
          ]);
        const activeRunIds = running(params.sessionKey).map((run) => run.runId);
        return ok({ messages, sessionInfo: { hasActiveRun: activeRunIds.length > 0, activeRunIds } });
      }
      case "chat.abort": {
        const run = this.runs.get(String(params.runId));
        if (run === undefined || run.state === "done") return ok({ ok: true, aborted: false, runIds: [] });
        run.state = "done";
        this.#broadcast({ runId: run.runId, sessionKey: run.sessionKey, seq: 3, state: "aborted" });
        return ok({ ok: true, aborted: true, runIds: [run.runId] });
      }
      default:
        return refuse({ code: "INVALID_REQUEST", message: `Unknown method ${method}` });
    }
  }

  #broadcast(payload: object): void {
    for (const socket of this.#sockets) send(socket, { type: "event", event: "chat", payload });
  }
}

const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }], openclawDisplayContent: [] });
const send = (socket: WebSocket, frame: object): void => socket.send(JSON.stringify(frame));
