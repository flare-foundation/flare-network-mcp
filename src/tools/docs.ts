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
        `Search Flare Developer Hub sections (${DOCS_ORIGIN}). ` +
        "Ranks every section with BM25 (heading path ×3, page title ×2, section text ×1) and a semantic match for related wording. " +
        "Each result has a heading path, a link with a #anchor, a word count, and an excerpt. " +
        "Pass that link, or its section anchor, to docs_fetch to read the section rather than the whole page. " +
        "The section index is rebuilt when the SHA-256 of llms.txt changes, or after 10 minutes.",
      inputSchema: {
        query: z.string().min(1).describe('Search text, e.g. "proof-based flow" or "FTSO price feeds"'),
        limit: z.number().int().min(1).max(20).optional().describe("Maximum number of sections to return (default 5)"),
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
        `Fetch one Flare Developer Hub page from ${DOCS_ORIGIN}, or a single section of it. ` +
        "Pass a URL from docs_search. A #anchor on the URL, or section, returns only that section. " +
        "A URL without .md is fetched as the Markdown twin (for example /ftso/overview → /ftso/overview.md).",
      inputSchema: {
        url: z.string().url().describe(`Page URL, e.g. ${DOCS_ORIGIN}/smart-accounts/overview`),
        section: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Section anchor from docs_search, for example proof-based-flow-payment-reference. A #anchor on url is used when this is omitted. Omit both to read the whole page.",
          ),
      },
      annotations: readAnnotations,
    },
    handler(async ({ url, section }) => fetchDoc(url, section)),
  );
}
