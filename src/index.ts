#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { getAccount } from "./clients.js";
import { DEFAULT_NETWORK } from "./config.js";
import { startHttpServer } from "./http.js";
import { readOnlyFromEnv } from "./mode.js";
import { createServer } from "./server.js";

// `--http` or MCP_TRANSPORT=http serves Streamable HTTP; otherwise stdio for local clients.
const useHttp = process.argv.includes("--http") || process.env.MCP_TRANSPORT?.trim().toLowerCase() === "http";

if (useHttp) {
  try {
    await startHttpServer();
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
} else {
  await createServer().connect(new StdioServerTransport());
  const signer = getAccount();
  const readOnly = readOnlyFromEnv();
  console.error(
    `Flare Network MCP running on stdio (default network ${DEFAULT_NETWORK}, ${readOnly ? "read-only, " : ""}signer ${signer ? signer.address : "none — transaction builders only"})`,
  );
}
