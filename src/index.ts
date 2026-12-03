#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { DEFAULT_NETWORK } from "./core/config.js";
import { startHttpServer } from "./server/http.js";
import { createServer } from "./server/server.js";

// `--http` or MCP_TRANSPORT=http serves Streamable HTTP; otherwise stdio for local clients.
const useHttp = process.argv.includes("--http") || process.env.MCP_TRANSPORT?.trim().toLowerCase() === "http";

if (useHttp) {
  await startHttpServer().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
} else {
  serveStdio(createServer, { onerror: (error) => console.error("MCP stdio error:", error) });
  console.error(`Flare Network MCP running on stdio (default network ${DEFAULT_NETWORK}, read-only)`);
}
