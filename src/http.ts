import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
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
  const allowedHosts = list("MCP_ALLOWED_HOSTS");
  const allowedOrigins = list("MCP_ALLOWED_ORIGINS");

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
    if (url.pathname === "/favicon.ico" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" }).end(FAVICON_SVG);
      return;
    }
    // POST "/" too, so a client configured with just the host (https://mcp.flare.network) works.
    // GET "/" is the public page. GET on the MCP path stays 405 unless a browser asked for HTML.
    if (url.pathname !== path && url.pathname !== "/") {
      json(res, 404, { error: "Not found" });
      return;
    }
    if (req.method === "GET" && (url.pathname === "/" || prefersHtml(req))) {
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

    let body: unknown;
    try {
      body = await readJson(req);
    } catch (error) {
      rpcError(res, 400, (error as Error).message);
      return;
    }

    const message = body as { method?: unknown; params?: { clientInfo?: { name?: unknown } } } | null;
    if (message?.method === "initialize") recordSession(message.params?.clientInfo?.name);

    const server = createServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      ...(allowedHosts || allowedOrigins ? { enableDnsRebindingProtection: true, allowedHosts, allowedOrigins } : {}),
    });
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
