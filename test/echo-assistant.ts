// An OpenClaw Gateway stand-in as a program, for tests in other languages and
// of the client program. It prints its address, answers "Answer to <text>",
// leaves texts with "wait" unanswered, and prints every text it was given.

import { FakeGateway } from "./fake-gateway.ts";

const gateway = await new FakeGateway().listen();
console.log(gateway.url);
process.stdin.on("end", () => process.exit(0)).resume();
for (;;) {
  const run = await gateway.nextRun();
  console.log(JSON.stringify(run.text));
  if (!run.text.includes("wait")) setImmediate(() => gateway.answer(run, `Answer to ${run.text}`));
}
