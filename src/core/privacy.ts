import { createHmac, randomBytes } from "node:crypto";
import { LOG_ANONYMIZE, LOG_SECRET } from "./config.js";

if (LOG_ANONYMIZE && !LOG_SECRET) {
  console.error("MCP_LOG_SECRET is not set: log pseudonyms use a per-process key, so each pod labels the same caller differently.");
}
const key = LOG_SECRET ?? randomBytes(32);

/**
 * A label for `value` that stays the same for one UTC day and cannot be turned back into the value without the key.
 * IPs and hex are case-insensitive; XRPL addresses are not.
 */
export function pseudonym(kind: "ip" | "id", value: string) {
  const normalized = kind === "ip" || /^(0x)?[0-9a-f]+$/i.test(value) ? value.toLowerCase() : value;
  const day = new Date().toISOString().slice(0, 10);
  return `${kind}_${createHmac("sha256", key).update(`${day}|${normalized}`).digest("hex").slice(0, 12)}`;
}

// EVM addresses, 32-byte or longer hex (transaction ids, ABI-encoded requests), XRPL r-addresses, P- and C-chain addresses.
const PERSONAL = /\b0x[0-9a-f]{40}\b|\b(?:0x)?[0-9a-f]{64,}\b|\br[1-9A-HJ-NP-Za-km-z]{24,34}\b|\b[PC]-[a-z]+1[02-9ac-hj-np-z]{38}\b/gi;
const URL_QUERY = /(https?:\/\/[^\s"?#]+)\?[^\s"#]*/g;
// Hex longer than 64 bytes (ABI-encoded requests, calldata) can carry a Web2Json request with its API keys.
const BLOB = /\b0x([0-9a-f]{8})[0-9a-f]{121,}\b/gi;
/** Web2Json request parts that can hold the caller's API keys for the attested service. */
const SECRET_FIELDS = new Set(["headers", "queryParams", "body"]);

/** Text for logs and spans: URL queries redacted, long hex shortened and, with MCP_LOG_ANONYMIZE, addresses and hashes pseudonymized. */
export const forLog = (text: string, anonymize = LOG_ANONYMIZE) => {
  const safe = text
    .replace(URL_QUERY, "$1?[redacted]")
    .replace(BLOB, (match, head: string) => `0x${head}…(${Math.ceil((match.length - 2) / 2)} bytes)`);
  return anonymize ? safe.replace(PERSONAL, (match) => pseudonym("id", match)) : safe;
};

/** Tool arguments as JSON for logs and spans, with Web2Json headers, query parameters and body redacted at any depth. */
export const argsForLog = (args: unknown, anonymize = LOG_ANONYMIZE) =>
  forLog(
    JSON.stringify(args ?? {}, (key, v) => (SECRET_FIELDS.has(key) ? "[redacted]" : typeof v === "bigint" ? `${v}` : v)),
    anonymize,
  );

/** The caller's IP, or with MCP_LOG_ANONYMIZE its daily pseudonym. */
export const ipForLog = (ip: string | undefined, anonymize = LOG_ANONYMIZE) => (ip && anonymize ? pseudonym("ip", ip) : ip);
