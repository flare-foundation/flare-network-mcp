import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { DOCS_ORIGIN, fetchDoc, searchDocs } from "../docs.js";
import { handler } from "../format.js";
import { readAnnotations } from "./common.js";

export function registerDocsTools(server: McpServer) {
  server.registerTool(
    "docs_search",
    {
      title: "Search Flare docs",
      description:
        `Search the Flare Developer Hub (${DOCS_ORIGIN}). Matches page titles, URLs and the short descriptions in llms.txt. ` +
        "Use docs_fetch with a result URL to read the page. The index is kept until the SHA-256 of llms.txt changes, which the next search checks.",
      inputSchema: {
        query: z.string().min(1).describe('Search text, e.g. "FTSO price feeds" or "FAssets minting"'),
        limit: z.number().int().min(1).max(20).optional().describe("Maximum number of pages to return (default 5)"),
      },
      annotations: readAnnotations,
    },
    handler(async ({ query, limit = 5 }) => {
      const results = await searchDocs(query, limit);
      return { count: results.length, results };
    }),
  );

  server.registerTool(
    "docs_fetch",
    {
      title: "Fetch a Flare docs page",
      description:
        `Fetch one Flare Developer Hub page from ${DOCS_ORIGIN} and return its Markdown. ` +
        "Pass a page URL from docs_search. A URL without .md is fetched as the Markdown twin (for example /ftso/overview → /ftso/overview.md).",
      inputSchema: {
        url: z.string().url().describe(`Page URL, e.g. ${DOCS_ORIGIN}/ftso/overview`),
      },
      annotations: readAnnotations,
    },
    handler(async ({ url }) => fetchDoc(url)),
  );
}
