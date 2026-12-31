// Runs a simulated testbed on free ports until stdin ends.
import { startTestbed } from "../examples/testbed/testbed.ts";

const testbed = await startTestbed({ directory: process.argv[2]!, simulate: true, pageHosts: ["my-mac"], publicPort: 0, localPort: 0, limits: { pickupMs: 15_000, workMs: 15_000 } });
console.log(JSON.stringify({ page: testbed.page, base: testbed.base }));
process.stdin.resume().once("end", () => void testbed.close().then(() => process.exit(0)));
