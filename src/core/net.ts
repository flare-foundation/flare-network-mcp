import { BlockList, isIP } from "node:net";

/**
 * Non-global addresses. `::/96` is the unspecified address, loopback, and the deprecated
 * IPv4-compatible range. `::ffff:0:0/96` is not listed here: Node treats an IPv4 check as mapped,
 * so that prefix would block every public IPv4 address. An IPv6 check of a mapped address still
 * matches the IPv4 rules below.
 */
const blockedAddresses = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blockedAddresses.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
  ["::", 96],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 32],
  ["2001:2::", 48],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  blockedAddresses.addSubnet(address, prefix, "ipv6");
}

/** `.svc` because cluster DNS search domains turn `name.namespace.svc` into an in-cluster address. */
const blockedName = /^(localhost|metadata\.goog)$|\.(localhost|local|localdomain|internal|svc|cluster\.local|home\.arpa|onion)$/i;

/** Lowercase, without IPv6 brackets or a trailing dot. Pass `URL.hostname`, which has already decoded hex and decimal IPv4. */
export function normalizeHost(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/** A non-public IP address. */
export const isBlockedAddress = (address: string) => blockedAddresses.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");

/**
 * A host that is plainly not on the public internet, without a DNS lookup: a non-public IP literal, localhost,
 * a single label, an empty label, or an internal suffix. A public name can still resolve to a private address.
 */
export function isNonPublicHost(host: string): boolean {
  if (!host) return true;
  if (isIP(host)) return isBlockedAddress(host);
  return !host.includes(".") || blockedName.test(host) || host.split(".").includes("");
}
