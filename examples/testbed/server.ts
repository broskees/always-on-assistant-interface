// Starts the testbed. See README.md beside this file.
//
//   node --run testbed -- --simulate             stand-ins for all six assistants
//   node --run testbed                           OpenClaw and Hermes
//   node --run testbed -- https://YOUR-ADDRESS   all six

import * as path from "node:path";
import { startTestbed } from "./testbed.ts";

const args = process.argv.slice(2);
const simulate = args.includes("--simulate");
const base = args.find((argument) => argument !== "--simulate");
if (base !== undefined && (!URL.canParse(base) || new URL(base).protocol !== "https:")) {
  console.error("The public address must start with https://");
  process.exit(1);
}
const directory = path.resolve(process.env.AAI_TESTBED_DIR ?? ".aai-testbed", simulate ? "simulated" : "real");
const log = (what: string, detail: object = {}): void => console.log(JSON.stringify({ at: new Date().toISOString(), what, ...detail }));
const pageHosts = (process.env.AAI_TESTBED_PAGE_HOSTS ?? "").split(",").filter((host) => host !== "");
const testbed = await startTestbed({ directory, simulate, log, pageHosts, ...(base === undefined ? {} : { base }) });
console.log(`\nOpen ${testbed.page}\n`);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void testbed.close().then(() => process.exit(0)));
