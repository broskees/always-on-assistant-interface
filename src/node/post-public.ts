// POSTs to a URL that someone else chose, without letting it reach this
// machine or its network.

import * as dns from "node:dns";
import * as https from "node:https";
import * as net from "node:net";

const TIMEOUT_MS = 10_000;
const MAX_BODY = 64 * 1024;

const blocked = new net.BlockList();
for (const [address, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]] as const) {
  blocked.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) blocked.addSubnet(address, prefix, "ipv6");
const globalV6 = new net.BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

export function isPublicAddress(address: string): boolean {
  if (net.isIPv4(address)) return !blocked.check(address, "ipv4");
  // Only 2000::/3 is public, which also rules out IPv4-mapped addresses.
  return net.isIPv6(address) && globalV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
}

/** For `createMcpEvents({ post })`. HTTPS and public addresses only; redirects are returned, not followed. */
export function postPublic(url: string, { headers, body }: { headers: { [name: string]: string }; body: string }): Promise<{ status: number; body: string }> {
  const target = new URL(url);
  const host = target.hostname.replace(/^\[|\]$/g, "");
  if (target.protocol !== "https:") return Promise.reject(new Error("Only https is allowed."));
  if (net.isIP(host) !== 0 && !isPublicAddress(host)) return Promise.reject(new Error("The address is not public."));

  // The socket connects to exactly the addresses checked here, so a DNS answer
  // that changes later cannot get around the check.
  const lookup: net.LookupFunction = (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error !== null) return callback(error, "");
      if (addresses.length === 0 || !addresses.every(({ address }) => isPublicAddress(address))) return callback(new Error("The address is not public."), "");
      if (options.all === true) callback(null, addresses);
      else callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };

  return new Promise((resolve, reject) => {
    const request = https.request(target, { method: "POST", headers: { ...headers, "content-length": String(Buffer.byteLength(body)) }, lookup, agent: false, signal: AbortSignal.timeout(TIMEOUT_MS) }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY) response.destroy(new Error("The response is too large."));
        else chunks.push(chunk);
      });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end(body);
  });
}
