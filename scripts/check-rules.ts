// Repository rules, enforced in the gate:
//
//   no-runtime-dependencies  package.json `dependencies` is empty.
//   no-host-names            no host product is named in anything that ships:
//                            this is an interface for any host.
//   portable-core            only src/node/ uses Node built-ins, so the rest
//                            runs on any modern JavaScript runtime.

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const problems: string[] = [];

const { dependencies = {} } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { dependencies?: object };
if (Object.keys(dependencies).length > 0) problems.push("no-runtime-dependencies: package.json has dependencies");

for (const directory of ["src", "spec", "json-schema"]) {
  for (const entry of fs.readdirSync(path.join(root, directory), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    const name = path.relative(root, full).split(path.sep).join("/");
    const text = fs.readFileSync(full, "utf8");
    if (/cochat|companion/i.test(text)) problems.push(`no-host-names: ${name}`);
    if (/\bfrom\s+"node:|import\(\s*"node:|\bprocess\.[a-z]|\bBuffer\b/.test(text) && !name.startsWith("src/node/")) problems.push(`portable-core: ${name}`);
  }
}

if (problems.length > 0) {
  process.stderr.write(`check:rules failed.\n${problems.map((problem) => `  ${problem}\n`).join("")}`);
  process.exitCode = 1;
} else process.stdout.write("check:rules passed.\n");
