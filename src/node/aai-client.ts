#!/usr/bin/env node
// `aai-client`: one assistant connection as a program, for hosts not written in
// JavaScript. The host starts it beside the assistant and passes link frames
// (spec/v1/link.schema.json) through.
//
//   stdin   the first line is the configuration, every later line one frame
//   stdout  one frame per line, nothing else
//           (a line ends at "\n" only: a text may hold U+2028)
//   stderr  why it could not start
//
// The configuration comes over stdin because it holds a secret, and arguments
// are visible to other programs. The program ends when stdin ends. The host may
// drop frames while the app is away: the app's half says hello when it is back,
// and repeats what was not answered.

import * as fs from "node:fs";
import { openHermes } from "../adapters/hermes/index.ts";
import { createDeviceIdentity, openOpenClaw } from "../adapters/openclaw/index.ts";
import type { DeviceIdentity } from "../adapters/openclaw/index.ts";
import { serveConnection } from "../link/client.ts";
import type { AssistantConnection } from "../runtime.ts";
import { SqliteStore } from "./sqlite-store.ts";

interface ClientConfig {
  adapter: "openclaw" | "hermes";
  connectionId: string;
  /** A SQLite file for this connection alone. It holds messages and the device key, so only its owner may read it. */
  store: string;
  url: string;
  /** For `hermes`, the token is its API server key. */
  auth: { token?: string; password?: string };
  /** For `openclaw` only. */
  agentId?: string;
}

const ADAPTERS = { openclaw: { schemes: ["ws:", "wss:"] }, hermes: { schemes: ["http:", "https:"] } };

/** Runs until stdin ends or the process is told to stop. */
async function run(): Promise<void> {
  const lines = linesOf(process.stdin.setEncoding("utf8"));
  const config = parseConfig((await lines.next()).value ?? "");

  // Made here first, so that it never exists with wider permissions.
  fs.closeSync(fs.openSync(config.store, "a", 0o600));
  const store = new SqliteStore(config.store);
  const { connectionId, url, auth, agentId } = config;
  const connection: AssistantConnection =
    config.adapter === "hermes"
      ? await openHermes({ connectionId, store, url, key: auth.token! })
      : await openOpenClaw({ connectionId, store, url, auth, device: await deviceOf(store, connectionId), ...(agentId === undefined ? {} : { agentId }) });
  const client = serveConnection(connection);
  const link = client.attach((frame) => void process.stdout.write(`${frame}\n`));

  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> =>
    (stopping ??= (async () => {
      client.close();
      await connection.close();
      await store.close();
      process.exit(0);
    })());
  process.stdout.on("error", () => void stop());
  process.once("SIGTERM", () => void stop());
  process.once("SIGINT", () => void stop());
  for await (const line of lines) link.receive(line);
  await stop();
}

/** Not `readline`: it also ends a line at U+2028 and U+2029, which JSON allows inside a text. */
async function* linesOf(input: AsyncIterable<string>): AsyncGenerator<string, undefined> {
  let line: string[] = [];
  for await (const chunk of input) {
    const [rest, ...next] = chunk.split("\n");
    line.push(rest!);
    for (const start of next) {
      yield line.join("");
      line = [start];
    }
  }
  if (line.join("") !== "") yield line.join("");
  return undefined;
}

/** The key the Gateway pairs with. A new one would need the owner's approval again, so it is kept. */
async function deviceOf(store: SqliteStore, connectionId: string): Promise<DeviceIdentity> {
  const scope = `device:${connectionId}`;
  const known = await store.transaction(scope, (tx) => tx.get("identity"));
  if (known !== undefined) return known as DeviceIdentity;
  const device = await createDeviceIdentity();
  await store.transaction(scope, (tx) => tx.put("identity", device));
  return device;
}

function parseConfig(line: string): ClientConfig {
  let value: Partial<ClientConfig> | null;
  try {
    value = JSON.parse(line) as Partial<ClientConfig> | null;
  } catch {
    // Without the text, which may hold the secret.
    throw new Error("The first line on stdin must be the configuration, as JSON.");
  }
  const text = (field: unknown): boolean => typeof field === "string" && field !== "";
  if (value === null || typeof value !== "object") throw new Error("The configuration must be an object.");
  if (typeof value.adapter !== "string" || !Object.hasOwn(ADAPTERS, value.adapter)) throw new Error(`The configuration needs a known "adapter": ${Object.keys(ADAPTERS).join(" or ")}.`);
  for (const name of ["connectionId", "store", "url"] as const) if (!text(value[name])) throw new Error(`The configuration needs "${name}".`);
  const { schemes } = ADAPTERS[value.adapter];
  if (!URL.canParse(value.url!) || !schemes.includes(new URL(value.url!).protocol)) throw new Error(`"url" must be a ${schemes.join(" or ")} address.`);
  if (!text(value.auth?.token) && (value.adapter === "hermes" || !text(value.auth?.password))) throw new Error('The configuration needs "auth" with a token or, for openclaw, a password.');
  if (value.agentId !== undefined && !text(value.agentId)) throw new Error('"agentId" must be text.');
  return value as ClientConfig;
}

run().catch((error: unknown) => {
  process.stderr.write(`aai-client: ${error instanceof Error ? error.message : "failed"}\n`);
  process.exit(1);
});
