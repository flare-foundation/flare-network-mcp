import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { hostHeaderValidation, NodeStreamableHTTPServerTransport, originValidation } from "@modelcontextprotocol/node";
import { getAccount } from "./clients.js";
import { DEFAULT_NETWORK } from "./config.js";
import { FAVICON_SVG, homePage } from "./home.js";
import { recordSession } from "./metrics.js";
import { createServer } from "./server.js";
import { shutdownTelemetry } from "./telemetry.js";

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
        reject(new Error("Request body too large"));
        req.destroy();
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

type McpMessage = {
  method?: unknown;
  params?: { name?: unknown; arguments?: unknown; clientInfo?: { name?: unknown; version?: unknown } };
} | null;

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
function logRequest(req: IncomingMessage, res: ServerResponse, path: string, start: number, message?: McpMessage) {
  const { method, params } = message ?? {};
  console.log(
    JSON.stringify({
      level: "info",
      msg: "mcp_request",
      ip: clientIp(req),
      country: header(req, "cf-ipcountry"),
      ua: header(req, "user-agent"),
      http: `${req.method} ${path.slice(0, 100)}`,
      method,
      tool: method === "tools/call" ? params?.name : undefined,
      args: method === "tools/call" ? JSON.stringify(params?.arguments ?? {}).slice(0, 1024) : undefined,
      client: method === "initialize" ? `${params?.clientInfo?.name}/${params?.clientInfo?.version}` : undefined,
      // 499: the client went away before the response was sent
      status: res.writableFinished ? res.statusCode : 499,
      ms: Math.round(performance.now() - start),
    }),
  );
}

/**
 * Serves MCP over Streamable HTTP (stateless: a fresh server and transport per request).
 *
 * Safety defaults:
 * - binds to 127.0.0.1 unless HOST is set; callers are not authenticated
 * - Read-only on every transport, including Nook. Transaction builders return an unsigned transaction. Nothing is signed or broadcast.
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

  const httpServer = createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");

    if (url.pathname === "/health" && req.method === "GET") {
      json(res, 200, { status: "ok", defaultNetwork: DEFAULT_NETWORK, signer: !!getAccount(), readOnly: true });
      return;
    }
    const start = performance.now();
    let message: McpMessage | undefined;
    res.on("close", () => logRequest(req, res, url.pathname, start, message));
    if (url.pathname === "/favicon.ico" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" }).end(FAVICON_SVG);
      return;
    }
    // POST "/" too, so a client configured with just the host (https://mcp.flare.network) works.
    // The page is only for browsers (Accept: text/html). Other GETs stay 405, which MCP clients already handle.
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
        .end(homePage());
      return;
    }
    if (req.method !== "POST") {
      // Stateless server: no standalone SSE stream (GET) and no sessions to delete (DELETE).
      rpcError(res, 405, "Method not allowed", { Allow: "POST" });
      return;
    }

    if (!guards.every((guard) => guard(req, res))) return;

    let body: unknown;
    try {
      body = await readJson(req);
    } catch (error) {
      rpcError(res, 400, (error as Error).message);
      return;
    }

    message = body as McpMessage;
    if (message?.method === "initialize") recordSession(message.params?.clientInfo?.name);

    const server = createServer();
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (error) {
      console.error("MCP request failed:", error);
      if (!res.headersSent) rpcError(res, 500, "Internal server error");
    }
  });

  await new Promise<void>((resolve) => httpServer.listen(port, host, resolve));
  const signer = getAccount();
  console.error(
    `Flare Network MCP listening on http://${host}:${port}${path} (default network ${DEFAULT_NETWORK}, read-only, signer ${signer ? signer.address : "none"})`,
  );

  const shutdown = () => httpServer.close(() => void shutdownTelemetry().finally(() => process.exit(0)));
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
