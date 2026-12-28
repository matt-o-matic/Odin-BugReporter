import { createHmac } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import { BlockList, isIP } from "node:net";
import http from "node:http";
import https from "node:https";

// Addresses an event callback may never reach: loopback, private, link-local, shared,
// multicast, and reserved. IPv4-mapped IPv6 addresses are checked against the IPv4 rules.
const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
])
  blocked.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["100::", 64], ["2001:db8::", 32],
  ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
])
  blocked.addSubnet(network, prefix, "ipv6");
// IPv6 must also be global unicast (2000::/3) outside documentation, 6to4, and Teredo.
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
for (const [network, prefix] of [["2001::", 32], ["2002::", 16], ["3fff::", 20]]) blocked.addSubnet(network, prefix, "ipv6");
const loopback = (address) => /^127\./.test(address) || address === "::1";
export const publicAddress = (address) => {
  if (typeof address !== "string" || address.includes("%")) return false;
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family !== 6) return false;
  // IPv4-mapped addresses are judged by the IPv4 rules.
  const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i.exec(address);
  if (mapped) {
    const v4 = mapped[1] ?? [parseInt(mapped[2], 16) >> 8, parseInt(mapped[2], 16) & 255, parseInt(mapped[3], 16) >> 8, parseInt(mapped[3], 16) & 255].join(".");
    return isIP(v4) === 4 && !blocked.check(v4, "ipv4");
  }
  return global6.check(address, "ipv6") && !blocked.check(address, "ipv6");
};

const hostMatches = (hostname, pattern) =>
  pattern.startsWith("*.") ? hostname.endsWith(pattern.slice(1)) && hostname.length > pattern.length - 1 : hostname === pattern;

// Event callbacks must use HTTPS to a public host. ChatGPT supplies the callback when it
// subscribes, so any public host is accepted unless `hosts` restricts them; the receiver then
// proves it wants the events through the signed challenge. `allowLoopback` admits plain HTTP
// to this machine for local validation only.
export function callbackProblem(value, { hosts = [], allowLoopback = false } = {}) {
  if (typeof value !== "string" || /[\x00-\x20]/.test(value)) return "The callback URL is invalid.";
  let url;
  try {
    url = new URL(value);
  } catch {
    return "The callback URL is invalid.";
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (url.username || url.password || url.hash) return "The callback URL cannot contain credentials or a fragment.";
  if (value.length > 2048) return "The callback URL is too long.";
  if (allowLoopback && url.protocol === "http:" && (loopback(hostname) || hostname === "localhost")) return null;
  if (url.protocol !== "https:") return "The callback URL must use HTTPS.";
  if (isIP(hostname) && !publicAddress(hostname)) return "The callback URL cannot use a private address.";
  if (hosts.length && !hosts.some((pattern) => hostMatches(hostname.toLowerCase(), pattern))) return "This callback host is not approved for Bug Reporter events.";
  return null;
}

// Resolves the callback host and refuses private answers at connection time, so a DNS
// change after validation cannot redirect delivery inside the network.
function guardedLookup(allowLoopback) {
  return (hostname, options, callback) =>
    dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error);
      const unsafe = addresses.find((entry) => !publicAddress(entry.address) && !(allowLoopback && loopback(entry.address)));
      if (unsafe || !addresses.length) return callback(Object.assign(new Error("Callback host resolves to a private address."), { code: "EPRIVATE" }));
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
}

// Posts JSON without following redirects and reads at most 64 KiB of the reply.
export function postCallback(url, { headers, body, allowLoopback = false, timeoutMs = 10000 }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url), client = target.protocol === "https:" ? https : http;
    const request = client.request(
      target,
      { method: "POST", headers: { ...headers, "Content-Length": Buffer.byteLength(body) }, lookup: guardedLookup(allowLoopback), timeout: timeoutMs },
      (response) => {
        const chunks = [];
        let size = 0;
        response.on("data", (chunk) => {
          size += chunk.length;
          if (size > 65536) request.destroy(new Error("Callback response is too large."));
          else chunks.push(chunk);
        });
        response.on("end", () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
        response.on("error", reject);
      },
    );
    request.on("timeout", () => request.destroy(new Error("Callback timed out.")));
    request.on("error", reject);
    request.end(body);
  });
}

// Standard Webhooks: whsec_ secrets are base64 keys of 24 to 64 bytes.
export function decodeSecret(value) {
  if (typeof value !== "string" || !/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const key = Buffer.from(value.slice(6), "base64");
  const canonical = (text) => text.replace(/=+$/, "");
  return key.length >= 24 && key.length <= 64 && canonical(key.toString("base64")) === canonical(value.slice(6)) ? key : null;
}

export function sign(key, id, seconds, body) {
  return "v1," + createHmac("sha256", key).update(`${id}.${seconds}.${body}`).digest("base64");
}

export function signedHeaders(key, { id, subscriptionId, body, now = Date.now() }) {
  const seconds = Math.floor(now / 1000);
  return {
    "Content-Type": "application/json",
    "webhook-id": id,
    "webhook-timestamp": String(seconds),
    "webhook-signature": sign(key, id, seconds, body),
    "X-MCP-Subscription-Id": subscriptionId,
  };
}
