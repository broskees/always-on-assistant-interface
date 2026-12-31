// Builds `aai-client` as one executable that needs no Node or Bun. Run it with Bun:
//
//   bun scripts/build-binary.ts                 for this machine, into build/
//   bun scripts/build-binary.ts linux-x64 …     for the named targets, or `all`

import * as path from "node:path";
import { fileURLToPath } from "node:url";

const TARGETS = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "windows-x64"];
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const named = process.argv.slice(2);
const targets = named.includes("all") ? TARGETS : named.length > 0 ? named : [`${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`];

// @ts-expect-error Bun's own API; this script never runs in Node.
const { build } = Bun;
for (const target of targets) {
  if (!TARGETS.includes(target)) throw new Error(`Unknown target ${target}. Known: ${TARGETS.join(", ")}.`);
  const outfile = path.join(root, "build", `aai-client-${target}${target.startsWith("windows") ? ".exe" : ""}`);
  const result = await build({
    entrypoints: [path.join(root, "src/node/aai-client.ts")],
    compile: { target: `bun-${target}`, outfile, autoloadDotenv: false, autoloadBunfig: false },
    plugins: [
      {
        name: "sqlite",
        setup(builder: { onResolve(filter: object, resolve: () => object): void }) {
          builder.onResolve({ filter: /^node:sqlite$/ }, () => ({ path: path.join(root, "scripts/bun-sqlite.ts") }));
        },
      },
    ],
  });
  if (!result.success) throw new AggregateError(result.logs, `Could not build ${target}.`);
  process.stdout.write(`${path.relative(root, outfile)}\n`);
}
