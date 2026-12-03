import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { DOCS_ORIGIN, fetchDoc, searchDocs } from "../protocols/docs.js";
import { readAnnotations } from "./common.js";
import { defineTool } from "./define.js";

export function registerDocsTools(server: McpServer) {
  defineTool(
    server,
    "docs_search",
    {
      title: "Search Flare docs",
      description:
        `Search Flare Developer Hub sections (${DOCS_ORIGIN}). ` +
        "Ranks every section with BM25 (heading path ×3, page title ×2, section text ×1). " +
        "Each result has a heading path, a link with a #anchor, a word count, and an excerpt. " +
        "Pass that link, or its section anchor, to docs_fetch to read the section rather than the whole page. " +
        "The section index is rebuilt in the background when the SHA-256 of llms.txt changes, or after a day.",
      inputSchema: z.object({
        query: z.string().min(1).describe('Search text, e.g. "proof-based flow" or "FTSO price feeds"'),
        limit: z.number().int().min(1).max(20).optional().describe("Maximum number of sections to return (default 5)"),
      }),
      outputSchema: z.object({
        count: z.number(),
        results: z.array(
          z.object({
            title: z.string().describe("Page title"),
            heading: z.array(z.string()).describe("Heading path to the section"),
            url: z.string().describe("Page URL with the section #anchor; pass it to docs_fetch"),
            section: z.string().describe("Section anchor"),
            words: z.number(),
            excerpt: z.string(),
          }),
        ),
      }),
      annotations: readAnnotations,
    },
    async ({ query, limit = 5 }) => {
      const results = await searchDocs(query, limit);
      return { count: results.length, results };
    },
  );

  defineTool(
    server,
    "docs_fetch",
    {
      title: "Fetch a Flare docs page",
      description:
        `Fetch one Flare Developer Hub page from ${DOCS_ORIGIN}, or a single section of it. ` +
        "Pass a URL from docs_search. A #anchor on the URL, or section, returns only that section. " +
        "A URL without .md is fetched as the Markdown twin (for example /ftso/overview → /ftso/overview.md).",
      inputSchema: z.object({
        url: z.string().url().describe(`Page URL, e.g. ${DOCS_ORIGIN}/smart-accounts/overview`),
        section: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Section anchor from docs_search, for example proof-based-flow-payment-reference. A #anchor on url is used when this is omitted. Omit both to read the whole page.",
          ),
      }),
      outputSchema: z.object({
        url: z.string(),
        section: z.string().optional().describe("Section anchor, when one section was read"),
        heading: z.array(z.string()).optional(),
        words: z.number().optional(),
        markdown: z.string(),
      }),
      annotations: readAnnotations,
    },
    async ({ url, section }) => fetchDoc(url, section),
  );
}
