// Calls to the Hermes API server. Knows nothing about turns.

/** Hermes answered, and the answer was no. Every other error means that no answer came. */
export class HermesError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterMs: number | undefined;

  constructor(status: number, body: string, retryAfter: string | null) {
    const { error } = parse(body) as { error?: { message?: unknown; code?: unknown } };
    super(typeof error?.message === "string" ? error.message : `status ${status}`);
    this.status = status;
    this.code = typeof error?.code === "string" ? error.code : "";
    const seconds = Number(retryAfter);
    this.retryAfterMs = retryAfter !== null && seconds > 0 ? Math.min(seconds, 60) * 1000 : undefined;
  }
}

export type Json = { [key: string]: unknown };

export interface ApiOptions {
  url: string;
  key: string;
  requestTimeoutMs: number;
  /** Aborted when the connection closes. */
  signal: AbortSignal;
}

/** Hermes writes a comment every 10 seconds, so a longer silence means that the connection died. */
const SILENCE_MS = 30_000;

export class HermesApi {
  readonly #options: ApiOptions;
  readonly #base: string;

  constructor(options: ApiOptions) {
    this.#options = options;
    // Hermes documents its address with /v1 for other clients.
    this.#base = options.url.replace(/\/+$/, "").replace(/\/v1$/, "");
  }

  async call(method: "GET" | "POST", path: string, body?: Json, headers: { [name: string]: string } = {}): Promise<Json> {
    const response = await this.#fetch(path, AbortSignal.any([this.#options.signal, AbortSignal.timeout(this.#options.requestTimeoutMs)]), {
      method,
      headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return parse(await response.text());
  }

  /** The run's events. Hermes repeats them from the first for every reader. */
  async *events(runId: string, signal: AbortSignal): AsyncGenerator<Json> {
    const silence = new AbortController();
    let timer = setTimeout(() => silence.abort(), SILENCE_MS);
    try {
      const response = await this.#fetch(`/v1/runs/${encodeURIComponent(runId)}/events`, AbortSignal.any([this.#options.signal, signal, silence.signal]));
      const decoder = new TextDecoder();
      let rest = "";
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        clearTimeout(timer);
        timer = setTimeout(() => silence.abort(), SILENCE_MS);
        const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
        rest = lines.pop()!;
        for (const line of lines) if (line.startsWith("data:")) yield parse(line.slice(5));
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async #fetch(path: string, signal: AbortSignal, init: { method?: string; headers?: { [name: string]: string }; body?: string } = {}): Promise<Response> {
    // A redirect could take the key somewhere else.
    const response = await fetch(this.#base + path, { ...init, headers: { ...init.headers, authorization: `Bearer ${this.#options.key}` }, redirect: "error", signal });
    if (!response.ok) throw new HermesError(response.status, await response.text(), response.headers.get("retry-after"));
    return response;
  }
}

function parse(text: string): Json {
  try {
    return record(JSON.parse(text));
  } catch {
    return {};
  }
}

export function record(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {};
}
