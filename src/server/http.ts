import { createReadStream, statSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { hostHeaderValidation, originValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { trace } from "@opentelemetry/api";
import { DEFAULT_NETWORK } from "../core/config.js";
import { publicDir, readPublicFiles } from "./home.js";
import { describeRequest, measureRequest, recordBlocked, recordSession, type RequestInfo } from "../core/metrics.js";
import { argsForLog, ipForLog } from "../core/privacy.js";
import { createServer } from "./server.js";
import { shutdownTelemetry } from "../telemetry.js";

const env = (key: string) => process.env[key]?.trim() || undefined;
const flag = (key: string) => /^(1|true|yes)$/i.test(env(key) ?? "");
const list = (key: string) =>
  env(key)
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/** Allowlist entries as hostnames, so `https://app.example.com` and `localhost:3000` still work. */
const hostnames = (key: string) =>
  list(key)?.map((entry) => {
    try {
      return new URL(entry.includes("://") ? entry : `http://${entry}`).hostname;
    } catch {
      return entry;
    }
  });

const MAX_BODY_BYTES = 1024 * 1024;

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
}

const rpcError = (res: ServerResponse, status: number, message: string, headers?: Record<string, string>) =>
  json(res, status, { jsonrpc: "2.0", error: { code: -32000, message }, id: null }, headers);

/** Launch-page files only. Anything else under /media stays 404, and the bodies are streamed so a video is not buffered. */
const MEDIA_FILES: ReadonlyArray<readonly [string, string]> = [
  ["flare-mcp-use-cases-16x9.mp4", "video/mp4"],
  ["flare-mcp-use-cases-1x1.mp4", "video/mp4"],
  ["flare-mcp-use-cases-16x9-light.mp4", "video/mp4"],
  ["flare-mcp-use-cases-1x1-light.mp4", "video/mp4"],
  ["poster-16x9.jpg", "image/jpeg"],
  ["poster-1x1.jpg", "image/jpeg"],
  ["poster-16x9-light.jpg", "image/jpeg"],
  ["poster-1x1-light.jpg", "image/jpeg"],
];

type MediaFile = { file: string; type: string; size: number };

function loadMedia(): Map<string, MediaFile> {
  return new Map(
    MEDIA_FILES.map(([name, type]) => {
      const file = join(publicDir, "media", name);
      return [`/media/${name}`, { file, type, size: statSync(file).size }];
    }),
  );
}

/** `bytes=0-`, `bytes=0-1`, and `bytes=-500`. A multi-range or inverted range is refused. */
function byteRange(header: string, size: number): { start: number; end: number } | "invalid" {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return "invalid";
  const suffix = match[1] === "";
  const start = suffix ? Math.max(size - Number(match[2]), 0) : Number(match[1]);
  const end = suffix || match[2] === "" ? size - 1 : Number(match[2]);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= size || end < start) return "invalid";
  return { start, end: Math.min(end, size - 1) };
}

function serveMedia(req: IncomingMessage, res: ServerResponse, media: MediaFile) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    json(res, 405, { error: "Method not allowed" }, { Allow: "GET, HEAD" });
    return;
  }
  const headers: Record<string, string | number> = {
    "Content-Type": media.type,
    "Accept-Ranges": "bytes",
    "Cache-Control": "public, max-age=86400",
    "X-Content-Type-Options": "nosniff",
  };
  const requested = [req.headers.range].flat()[0];
  let start = 0;
  let end = media.size - 1;
  if (requested) {
    const range = byteRange(requested, media.size);
    if (range === "invalid") {
      res.writeHead(416, { "Content-Range": `bytes */${media.size}` }).end();
      return;
    }
    start = range.start;
    end = range.end;
    headers["Content-Range"] = `bytes ${start}-${end}/${media.size}`;
  }
  headers["Content-Length"] = end - start + 1;
  res.writeHead(requested ? 206 : 200, headers);
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  const stream = createReadStream(media.file, { start, end });
  const stop = () => stream.destroy();
  stream.on("error", () => {
    res.off("close", stop);
    if (!res.headersSent) res.writeHead(500).end();
    else res.destroy();
  });
  res.on("close", stop);
  stream.pipe(res);
}

/** Browsers ask for text/html. MCP clients ask for JSON or an event stream, and keep the 405. */
function prefersHtml(req: IncomingMessage): boolean {
  const accept = req.headers.accept;
  const header = Array.isArray(accept) ? accept.join(",") : (accept ?? "");
  return header.split(",").some((part) => part.split(";")[0]?.trim().toLowerCase() === "text/html");
}

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.removeAllListeners("data").removeAllListeners("end").pause();
        reject(Object.assign(new Error("Request body too large"), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

type McpMessage = { params?: { name?: unknown; arguments?: unknown } } | null;

const header = (req: IncomingMessage, name: string) => [req.headers[name]].flat()[0]?.slice(0, 200);

// Behind Cloudflare the client is CF-Connecting-IP; behind the GCP LB alone it's the second-to-last X-Forwarded-For entry.
const clientIp = (req: IncomingMessage) =>
  header(req, "cf-connecting-ip") ||
  header(req, "x-forwarded-for")
    ?.split(",")
    .map((s) => s.trim())
    .at(-2) ||
  req.socket.remoteAddress;

/** One JSON line per request, so Loki can tell who is calling (every request, unlike sampled traces). */
function logRequest(req: IncomingMessage, res: ServerResponse, path: string, start: number, message?: McpMessage, info?: RequestInfo) {
  const { method, protocolVersion, clientName, clientVersion, blocked } = info ?? {};
  const params = message?.params;
  console.log(
    JSON.stringify({
      level: "info",
      msg: "mcp_request",
      ip: ipForLog(clientIp(req)),
      country: header(req, "cf-ipcountry"),
      ua: header(req, "user-agent"),
      http: `${req.method} ${path.slice(0, 100)}`,
      method,
      tool: method === "tools/call" ? params?.name : undefined,
      args: method === "tools/call" ? argsForLog(params?.arguments).slice(0, 1024) : undefined,
      client: clientName ? `${clientName}/${clientVersion}` : undefined,
      protocol: protocolVersion,
      // 499: the client went away before the response was sent
      status: res.writableFinished ? res.statusCode : 499,
      ms: Math.round(performance.now() - start),
      blocked,
    }),
  );
}

/**
 * Serves MCP over Streamable HTTP: 2026-07-28 requests, and 2025-era requests statelessly.
 *
 * Safety defaults:
 * - binds to 127.0.0.1 unless HOST is set; callers are not authenticated
 * - Read-only on every transport. Transaction builders return an unsigned transaction. Nothing is signed or broadcast.
 */
export async function startHttpServer() {
  const host = env("HOST") ?? "127.0.0.1";
  const port = Number(env("PORT") ?? 3000);
  const path = env("MCP_PATH") ?? "/mcp";
  const allowedHosts = hostnames("MCP_ALLOWED_HOSTS");
  const allowedOrigins = hostnames("MCP_ALLOWED_ORIGINS");
  // DNS-rebinding guards from the SDK: each answers 403 itself and returns false. Any port; a request without Origin passes.
  const guards = [
    ...(allowedHosts?.length ? [hostHeaderValidation(allowedHosts)] : []),
    ...(allowedOrigins?.length ? [originValidation(allowedOrigins)] : []),
  ];

  if (flag("MCP_ALLOW_REMOTE_EXECUTE")) {
    throw new Error(
      "MCP_ALLOW_REMOTE_EXECUTE is refused in HTTP mode. This server does not authenticate callers, so a reachable signer could be spent by anyone.",
    );
  }
  // MCP POSTs per caller IP per clock minute, counted on each replica; 0 turns it off. A new minute drops the counts.
  const rateLimit = Number(env("MCP_RATE_LIMIT_PER_MINUTE") ?? 120);
  if (!(rateLimit >= 0)) throw new Error(`MCP_RATE_LIMIT_PER_MINUTE must be 0 or more, got "${env("MCP_RATE_LIMIT_PER_MINUTE")}".`);
  let minute = 0;
  let counts = new Map<string, number>();
  /** Counts a request from `ip`. Returns 0, or the seconds until the next minute when `ip` is over the limit. */
  const retryAfterFor = (ip: string) => {
    const now = Date.now();
    if (Math.floor(now / 60_000) !== minute) [minute, counts] = [Math.floor(now / 60_000), new Map()];
    const count = (counts.get(ip) ?? 0) + 1;
    counts.set(ip, count);
    return rateLimit > 0 && count > rateLimit ? Math.ceil((60_000 - (now % 60_000)) / 1000) : 0;
  };
  const { homePage, favicon } = readPublicFiles();
  const media = loadMedia();
  const onerror = (error: Error) => console.error("MCP request failed:", error);
  const mcp = createMcpHandler(createServer, { legacy: "stateless", onerror });
  const handleMcp = toNodeHandler(mcp, { onerror });

  const httpServer = createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");

    if (url.pathname === "/health" && req.method === "GET") {
      json(res, 200, { status: "ok", defaultNetwork: DEFAULT_NETWORK, readOnly: true });
      return;
    }
    const start = performance.now();
    // The HTTP instrumentation takes client.address from X-Forwarded-For; use the same value as the request log.
    trace.getActiveSpan()?.setAttribute("client.address", ipForLog(clientIp(req)) ?? "unknown");
    let message: McpMessage | undefined;
    let info: RequestInfo | undefined;
    res.on("close", () => logRequest(req, res, url.pathname, start, message, info));
    if (url.pathname === "/favicon.ico" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" }).end(favicon);
      return;
    }
    const file = media.get(url.pathname);
    if (file) {
      serveMedia(req, res, file);
      return;
    }
    // POST "/" too, so a client configured with just the host (https://mcp.flare.network) works.
    // The page is only for browsers (Accept: text/html). Other GETs on / and /mcp stay 405.
    if (url.pathname !== path && url.pathname !== "/") {
      json(res, 404, { error: "Not found" });
      return;
    }
    if (req.method === "GET" && prefersHtml(req)) {
      res
        .writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        })
        .end(homePage);
      return;
    }
    if (req.method !== "POST") {
      // Stateless server: no standalone SSE stream (GET) and no sessions to delete (DELETE).
      rpcError(res, 405, "Method not allowed", { Allow: "POST" });
      return;
    }

    // Before the body is read, so a flood is cheap. The IP is only trustworthy behind Cloudflare, as in production.
    const retryAfter = retryAfterFor(clientIp(req) ?? "unknown");
    if (retryAfter > 0) {
      info = { blocked: "rate_limited" };
      recordBlocked("rate_limited");
      rpcError(res, 429, `Too many requests. Try again in ${retryAfter} s.`, { "Retry-After": String(retryAfter) });
      return;
    }

    if (!guards.every((guard) => guard(req, res))) return;

    let body: unknown;
    try {
      body = await readJson(req);
    } catch (error) {
      const status = (error as { status?: number }).status ?? 400;
      rpcError(res, status, (error as Error).message, status === 413 ? { Connection: "close" } : undefined);
      if (status === 413) res.on("finish", () => req.destroy());
      return;
    }

    message = body as McpMessage;
    info = describeRequest(body, header(req, "mcp-protocol-version"));
    if (info.method === "initialize" || info.method === "server/discover") recordSession(info.clientName);

    try {
      await measureRequest(
        info,
        () => handleMcp(req, res, body),
        () => res.statusCode,
      );
    } catch (error) {
      console.error("MCP request failed:", error);
      if (!res.headersSent) rpcError(res, 500, "Internal server error");
    }
  });

  await new Promise<void>((resolve) => httpServer.listen(port, host, resolve));
  console.error(`Flare Network MCP listening on http://${host}:${port}${path} (default network ${DEFAULT_NETWORK}, read-only)`);

  const shutdown = () =>
    httpServer.close(
      () =>
        void mcp
          .close()
          .then(shutdownTelemetry)
          .finally(() => process.exit(0)),
    );
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  return httpServer;
}
