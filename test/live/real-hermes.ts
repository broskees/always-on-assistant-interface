// Runs a real Hermes API server for tests: its own home folder, loopback only,
// and a stub model on this machine. Needs HERMES_BIN, the path of an installed
// `hermes` (v1.1.2 or later).

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { freePort } from "./real-gateway.ts";

export const KEY = "aai-live-test-key-0123456789abcdef";

export async function startRealHermes(modelPort: number) {
  const bin = process.env.HERMES_BIN;
  if (bin === undefined) throw new Error("Set HERMES_BIN to the path of an installed hermes.");
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "aai-hermes-"));
  const port = await freePort();
  // JSON is YAML too.
  fs.writeFileSync(
    path.join(home, "config.yaml"),
    JSON.stringify({ platform_toolsets: { api_server: ["terminal", "clarify"] }, model: { default: "stub", provider: "custom", base_url: `http://127.0.0.1:${modelPort}/v1`, api_key: "stub", context_length: 200_000 } }),
  );
  let child: ChildProcess;
  let log = "";
  const start = async (): Promise<void> => {
    // Only what the child needs: none of this machine's keys or settings.
    const env = { PATH: process.env.PATH, HOME: home, TMPDIR: os.tmpdir(), HERMES_HOME: home, HERMES_DISABLE_LAZY_INSTALLS: "1", API_SERVER_ENABLED: "true", API_SERVER_KEY: KEY, API_SERVER_HOST: "127.0.0.1", API_SERVER_PORT: String(port) };
    child = spawn(bin, ["gateway", "run"], { env, cwd: home, stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk) => (log += chunk));
    for (let attempt = 0; attempt < 160; attempt++) {
      if (child.exitCode !== null) throw new Error(`Hermes exited with ${child.exitCode}:\n${log.slice(-3000)}`);
      if (await fetch(`http://127.0.0.1:${port}/health`).then((response) => response.ok, () => false)) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`Hermes did not start:\n${log.slice(-3000)}`);
  };
  const stop = async (signal: NodeJS.Signals): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill(signal);
    await exited;
  };
  await start();
  return {
    url: `http://127.0.0.1:${port}`,
    log: () => log,
    /** SIGKILL is a crash; SIGTERM a normal restart. */
    stop,
    start,
    async dispose() {
      await stop("SIGKILL");
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}
