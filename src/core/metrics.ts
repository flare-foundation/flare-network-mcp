import { AsyncLocalStorage } from "node:async_hooks";
import { SUPPORTED_PROTOCOL_VERSIONS, type ServerContext } from "@modelcontextprotocol/server";
import { type Attributes, metrics, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { NETWORKS as NETWORK_NAMES } from "./config.js";
import { describeError } from "./format.js";
import { argsForLog, forLog } from "./privacy.js";

const meter = metrics.getMeter("flare-mcp");
const tracer = trace.getTracer("flare-mcp");

const operationDuration = meter.createHistogram("mcp.server.operation.duration", {
  unit: "s",
  advice: { explicitBucketBoundaries: [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 30, 60, 120, 300] },
});
const sessions = meter.createCounter("mcp.sessions", { description: "MCP connections (initialize or server/discover) by client name" });
const blocked = meter.createCounter("mcp.blocked", { description: "Requests refused as likely abuse, by reason" });

const NETWORKS = new Set<string>(NETWORK_NAMES);
const MAX_CLIENTS = 50;
const MAX_TEXT = 4096;
const clients = new Set<string>();
const PROTOCOL_VERSIONS = new Set<string>([...SUPPORTED_PROTOCOL_VERSIONS, "2026-07-28"]);
const METHODS = new Set([
  "initialize",
  "ping",
  "server/discover",
  "tools/list",
  "prompts/list",
  "prompts/get",
  "resources/list",
  "resources/templates/list",
  "resources/read",
  "completion/complete",
]);
const ENVELOPE = "io.modelcontextprotocol/";

/**
 * Why a caller was refused: over the rate limit, or a docs URL off the docs origin.
 * Only caller input, so a burst means probing.
 */
export type BlockReason = "rate_limited" | "docs_origin";

export type RequestInfo = { method?: string; protocolVersion?: string; clientName?: string; clientVersion?: string; blocked?: BlockReason };
const currentRequest = new AsyncLocalStorage<RequestInfo>();

/** Counts a refusal and marks the current request, so its `mcp_request` log line carries `blocked`. */
export function recordBlocked(reason: BlockReason) {
  blocked.add(1, { reason });
  const request = currentRequest.getStore();
  if (request) request.blocked = reason;
}

const knownVersion = (v: unknown) => (typeof v !== "string" ? undefined : PROTOCOL_VERSIONS.has(v) ? v : "other");
const text = (v: unknown) => (typeof v === "string" && v ? v.slice(0, 100) : undefined);

/** Method, protocol version and client of a JSON-RPC message: the 2026 _meta envelope, or initialize and the version header (2025). */
export function describeRequest(message: unknown, versionHeader?: string): RequestInfo {
  const { method, params } = (message ?? {}) as {
    method?: unknown;
    params?: { _meta?: Record<string, unknown>; protocolVersion?: unknown; clientInfo?: { name?: unknown; version?: unknown } };
  };
  const meta = params?._meta ?? {};
  const client = (meta[`${ENVELOPE}clientInfo`] ?? params?.clientInfo) as { name?: unknown; version?: unknown } | undefined;
  return {
    method: text(method),
    protocolVersion: knownVersion(
      meta[`${ENVELOPE}protocolVersion`] ?? (method === "initialize" ? params?.protocolVersion : versionHeader),
    ),
    clientName: text(client?.name),
    clientVersion: text(client?.version),
  };
}

/** Runs one MCP request with `info` visible to tool spans, and records its duration. instrument() records tools/call. */
export async function measureRequest(info: RequestInfo, run: () => Promise<void>, status: () => number) {
  const start = performance.now();
  let errorType: string | undefined;
  try {
    await currentRequest.run(info, run);
  } catch (error) {
    errorType = error instanceof Error ? error.name : "_OTHER";
    throw error;
  } finally {
    if (info.method && info.method !== "tools/call" && !info.method.startsWith("notifications/")) {
      errorType ??= status() >= 400 ? String(status()) : undefined;
      operationDuration.record((performance.now() - start) / 1000, {
        "mcp.method.name": METHODS.has(info.method) ? info.method : "other",
        ...(info.protocolVersion ? { "mcp.protocol.version": info.protocolVersion } : {}),
        ...(errorType ? { "error.type": errorType } : {}),
      });
    }
  }
}

export function recordSession(name: unknown) {
  let client = typeof name === "string" && name ? name.slice(0, 40) : "unknown";
  if (!clients.has(client)) {
    if (clients.size < MAX_CLIENTS) clients.add(client);
    else client = "other";
  }
  sessions.add(1, { client });
}

/** Runs a tool call in a span and records its duration. Errors are recorded by class name and rethrown. */
export function instrument<A, R>(
  name: string,
  run: (args: A, ctx: ServerContext) => Promise<R>,
): (args: A, ctx: ServerContext) => Promise<R> {
  return (input, ctx) => {
    const network = (input as { network?: unknown } | undefined)?.network;
    const envelope = ctx.mcpReq?.envelope as Record<string, unknown> | undefined;
    const version = knownVersion(envelope?.[`${ENVELOPE}protocolVersion`]) ?? currentRequest.getStore()?.protocolVersion;
    const attributes: Attributes = {
      "mcp.method.name": "tools/call",
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": name,
      "flare.network": typeof network === "string" && NETWORKS.has(network) ? network : "default",
      ...(version ? { "mcp.protocol.version": version } : {}),
    };
    const requestId = ctx.mcpReq?.id;
    const spanAttributes: Attributes = {
      ...attributes,
      ...(requestId !== undefined ? { "jsonrpc.request.id": String(requestId) } : {}),
      // A string, not an AnyValue map: Tempo can't search inside maps.
      "gen_ai.tool.call.arguments": argsForLog(input).slice(0, MAX_TEXT),
    };
    const start = performance.now();
    return tracer.startActiveSpan(`tools/call ${name}`, { kind: SpanKind.SERVER, attributes: spanAttributes }, async (span) => {
      try {
        return await run(input, ctx);
      } catch (error) {
        attributes["error.type"] = error instanceof Error ? error.name : "_OTHER";
        const message = forLog(describeError(error)).slice(0, MAX_TEXT);
        const stack = error instanceof Error && error.stack ? forLog(error.stack) : undefined;
        span.recordException({ name: String(attributes["error.type"]), message, stack });
        span.setAttribute("error.type", attributes["error.type"]).setStatus({ code: SpanStatusCode.ERROR, message });
        throw error;
      } finally {
        span.end();
        operationDuration.record((performance.now() - start) / 1000, attributes);
      }
    });
  };
}
