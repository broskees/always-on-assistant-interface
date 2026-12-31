// A fake Hermes API server. Its answers follow what Hermes 1.1.2 sent when
// test/live/hermes.live.ts ran against it, including the parts that surprise: a
// run cut off by a crash blocks its session until someone gives it up, and a
// run's events are repeated from the first for every reader.

import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { mailbox } from "./util.ts";

interface Run {
  run_id: string;
  session_id: string;
  input: string;
  status: string;
  output: string;
  error?: string;
  generation: number | null;
  pending: Record<string, unknown>[];
  events: object[];
  answers: { kind: string; value: unknown }[];
}

export class FakeHermes {
  readonly key = "fake-key";
  readonly runs = new Map<string, Run>();
  readonly keys = new Map<string, { body: string; runId: string }>();
  readonly requests: { method: string; path: string; headers: http.IncomingHttpHeaders }[] = [];
  readonly #started = mailbox<Run>();
  readonly #readers = new Set<{ run: Run; response: http.ServerResponse }>();
  #server: http.Server | undefined;
  #port = 0;
  durable = true;
  /** Answers to give to the next `POST /v1/runs` calls instead of starting a run. */
  readonly refusals: { status: number; code: string; retryAfter?: string }[] = [];
  /** Starts the next run but drops the connection instead of answering. */
  dropNextAnswer = false;

  get url(): string {
    return `http://127.0.0.1:${this.#port}`;
  }

  async listen(): Promise<this> {
    this.#server = http.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => this.#handle(request, response, body));
    });
    await new Promise<void>((resolve) => this.#server!.listen(this.#port, "127.0.0.1", resolve));
    this.#port = (this.#server.address() as AddressInfo).port;
    return this;
  }

  /** Cuts every connection. With `crash`, what runs is lost. */
  async stop({ crash = false } = {}): Promise<void> {
    if (crash) for (const run of this.runs.values()) if (run.status === "running") run.status = "unknown";
    this.#readers.clear();
    this.#server!.closeAllConnections();
    await new Promise((resolve) => this.#server!.close(resolve));
  }

  nextRun(): Promise<Run> {
    return this.#started.next();
  }

  emit(run: Run, event: string, fields: object = {}): void {
    const entry = { event, run_id: run.run_id, ...fields };
    run.events.push(entry);
    for (const reader of this.#readers) if (reader.run === run) reader.response.write(`data: ${JSON.stringify(entry)}\n\n`);
  }

  say(run: Run, text: string): void {
    this.emit(run, "message.delta", { delta: text });
  }

  ask(run: Run, control: { kind: "approval" | "clarify"; prompt_id: string; [field: string]: unknown }): void {
    run.pending.push({ ...control, execution_generation: run.generation });
    if (control.kind === "approval") run.status = "waiting_for_approval";
    this.emit(run, `${control.kind}.request`, control);
  }

  /** The question goes away without an answer from here. */
  expire(run: Run): void {
    run.pending = [];
    run.status = "running";
    this.emit(run, "approval.settled");
  }

  end(run: Run, status: "completed" | "failed" | "cancelled", output = "", error?: string): void {
    if (!["running", "waiting_for_approval", "queued"].includes(run.status)) return;
    Object.assign(run, { status, output, pending: [], ...(error === undefined ? {} : { error }) });
    this.emit(run, `run.${status}`);
    for (const reader of [...this.#readers]) if (reader.run === run) (reader.response.end(": stream closed\n\n"), this.#readers.delete(reader));
    this.#next(run.session_id);
  }

  #next(sessionId: string): void {
    const session = [...this.runs.values()].filter((run) => run.session_id === sessionId);
    if (session.some((run) => ["running", "waiting_for_approval", "unknown"].includes(run.status))) return;
    const run = session.find(({ status }) => status === "queued");
    if (run === undefined) return;
    run.status = "running";
    run.generation = this.runs.size;
    this.#started.push(run);
  }

  #handle(request: http.IncomingMessage, response: http.ServerResponse, body: string): void {
    const { method = "", url: path = "" } = request;
    this.requests.push({ method, path, headers: request.headers });
    const answer = (status: number, value: object, headers = {}): void => void response.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(value));
    const refuse = (status: number, code: string, headers = {}): void => answer(status, { error: { message: code, code } }, headers);
    if (request.headers.authorization !== `Bearer ${this.key}`) return refuse(401, "gateway_auth_failed");
    if (path === "/v1/capabilities") return answer(200, { features: { run_submission: true, run_stop: true, runs_idempotency: { supported: true, durable: this.durable } } });

    if (path === "/v1/runs" && method === "POST") {
      const refusal = this.refusals.shift();
      if (refusal !== undefined) return refuse(refusal.status, refusal.code, refusal.retryAfter === undefined ? {} : { "retry-after": refusal.retryAfter });
      const key = String(request.headers["idempotency-key"]);
      const known = this.keys.get(key);
      if (known !== undefined && known.body !== body) return refuse(409, "idempotency_key_conflict");
      const { input, session_id } = JSON.parse(body) as { input: string; session_id: string };
      const run: Run = known === undefined ? { run_id: `run_${this.runs.size + 1}`, session_id, input, status: "queued", output: "", generation: null, pending: [], events: [], answers: [] } : this.runs.get(known.runId)!;
      if (known === undefined) {
        this.keys.set(key, { body, runId: run.run_id });
        this.runs.set(run.run_id, run);
        this.#next(session_id);
      }
      if (this.dropNextAnswer) {
        this.dropNextAnswer = false;
        return void response.destroy();
      }
      return answer(202, { run_id: run.run_id, status: "started", replayed: known !== undefined });
    }

    const [, runId, action] = /^\/v1\/runs\/([^/]+)(?:\/([^/]+))?$/.exec(path) ?? [];
    const run = this.runs.get(runId ?? "");
    if (run === undefined) return refuse(404, "run_not_found");
    const shown = { object: "hermes.run", run_id: run.run_id, status: run.status, session_id: run.session_id, admission_id: `adm_${run.run_id}`, execution_generation: run.generation, pending_controls: run.pending, output: run.output, ...(run.error === undefined ? {} : { error: run.error }) };
    if (action === undefined) return answer(200, shown);
    if (action === "events") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`: open\n\n${run.events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}`);
      if (["completed", "failed", "cancelled", "unknown"].includes(run.status)) return void response.end();
      const reader = { run, response };
      this.#readers.add(reader);
      response.on("close", () => this.#readers.delete(reader));
      return;
    }
    const sent = JSON.parse(body) as Record<string, unknown>;
    if (action === "stop") {
      if (run.status === "unknown") return refuse(409, "unknown_execution");
      const active = ["queued", "running", "waiting_for_approval"].includes(run.status);
      if (active) this.end(run, "cancelled", "Operation interrupted.");
      return answer(200, { run_id: run.run_id, status: active ? "stopping" : run.status });
    }
    if (action === "resolve-unknown") {
      if (run.status !== "unknown" || sent.execution_generation !== run.generation || sent.admission_id !== shown.admission_id) return refuse(409, "stale_generation");
      // What Hermes says about such a run from then on.
      run.status = "cancelled";
      this.#next(run.session_id);
      return answer(200, { outcome: "interrupted" });
    }
    if (action === "approval" || action === "clarify") {
      const control = run.pending.find(({ prompt_id, kind }) => prompt_id === sent.request_id && kind === action);
      if (control === undefined || sent.execution_generation !== run.generation) return refuse(409, "approval_not_pending");
      run.pending = run.pending.filter((candidate) => candidate !== control);
      if (run.pending.length === 0) run.status = "running";
      run.answers.push({ kind: action, value: sent.choice ?? sent.answer });
      return answer(200, { status: "resolved" });
    }
    refuse(404, "not_found");
  }
}
