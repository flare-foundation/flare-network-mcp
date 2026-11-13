import { createHash } from "node:crypto";

/**
 * Flare Developer Hub pages, read live from the static site (https://dev.flare.network).
 * llms.txt is the page index; each page is also published as Markdown at the same path plus `.md`.
 * The parsed index is kept in memory and reused while the file's SHA-256 stays the same.
 * Each search revalidates with the site (If-None-Match, plus a content hash when the body is returned).
 * Page bodies are fetched on demand.
 */

export const DOCS_ORIGIN = "https://dev.flare.network";
const INDEX_URL = `${DOCS_ORIGIN}/llms.txt`;

export interface DocEntry {
  title: string;
  url: string;
  description?: string;
  section?: string;
}

const LINK = /^- \[([^\]]+)\]\((https?:\/\/[^)\s]+)\)(?::\s*(.+))?$/;

/** Pages linked from llms.txt. Later duplicates keep a description when the first copy had none. */
export function parseLlmsTxt(text: string): DocEntry[] {
  const byUrl = new Map<string, DocEntry>();
  let section: string | undefined;

  for (const line of text.split("\n")) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      section = heading[1];
      continue;
    }

    const match = LINK.exec(line.trim());
    if (!match) continue;

    let url: URL;
    try {
      url = new URL(match[2]);
    } catch {
      continue;
    }
    if (url.origin !== DOCS_ORIGIN) continue;

    const description = match[3]?.trim() || undefined;
    const key = canonicalUrl(url);
    const existing = byUrl.get(key);
    if (existing) {
      if (!existing.description && description) existing.description = description;
      continue;
    }

    byUrl.set(key, {
      title: match[1].trim(),
      url: key,
      description,
      section: section === "Table of Contents" ? undefined : section,
    });
  }

  return [...byUrl.values()];
}

function canonicalUrl(url: URL): string {
  url.hash = "";
  url.search = "";
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString();
}

const tokens = (value: string) =>
  value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1);

export function rankDocs(entries: DocEntry[], query: string, limit: number): DocEntry[] {
  const phrase = query.toLowerCase().trim();
  const queryTokens = tokens(phrase);
  if (queryTokens.length === 0) return [];

  const phraseInPath = phrase.replace(/\s+/g, "-");

  return entries
    .map((entry) => {
      const title = entry.title.toLowerCase();
      const path = new URL(entry.url).pathname.toLowerCase();
      const description = entry.description?.toLowerCase() ?? "";
      const section = entry.section?.toLowerCase() ?? "";
      let score = 0;

      if (title === phrase) score += 12;
      else if (title.includes(phrase)) score += 8;
      if (description.includes(phrase)) score += 3;
      if (phraseInPath.length > 2 && path.includes(phraseInPath)) score += 4;

      for (const token of queryTokens) {
        if (title.includes(token)) score += 4;
        if (path.includes(token)) score += 2;
        if (description.includes(token)) score += 2;
        if (section.includes(token)) score += 1;
      }

      return { entry, score };
    })
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title))
    .slice(0, limit)
    .map((hit) => hit.entry);
}

interface IndexCache {
  /** SHA-256 of the llms.txt body. */
  hash: string;
  etag?: string;
  entries: DocEntry[];
}

let indexCache: IndexCache | undefined;
let indexInFlight: Promise<DocEntry[]> | undefined;

const contentHash = (text: string) => createHash("sha256").update(text).digest("hex");

export function listDocs(): Promise<DocEntry[]> {
  if (indexInFlight) return indexInFlight;

  const pending = loadDocsIndex();
  indexInFlight = pending;
  pending.finally(() => {
    if (indexInFlight === pending) indexInFlight = undefined;
  });
  return pending;
}

/** Revalidate llms.txt. A matching hash or 304 keeps the parsed pages; a new hash replaces them. */
async function loadDocsIndex(): Promise<DocEntry[]> {
  const headers: Record<string, string> = {
    Accept: "text/plain",
    "User-Agent": "flare-mcp",
    "Cache-Control": "no-cache",
  };
  if (indexCache?.etag) headers["If-None-Match"] = indexCache.etag;

  let res: Response;
  try {
    res = await fetch(INDEX_URL, { headers, signal: AbortSignal.timeout(15_000) });
  } catch (error) {
    if (indexCache) return indexCache.entries;
    throw error;
  }

  if (res.status === 304 && indexCache) return indexCache.entries;
  if (!res.ok) {
    if (indexCache) return indexCache.entries;
    throw new Error(`Docs index returned ${res.status} for ${INDEX_URL}.`);
  }

  const text = await res.text();
  const hash = contentHash(text);
  const etag = res.headers.get("etag")?.trim() || undefined;
  if (indexCache?.hash === hash) {
    indexCache.etag = etag ?? indexCache.etag;
    return indexCache.entries;
  }

  indexCache = { hash, etag, entries: parseLlmsTxt(text) };
  return indexCache.entries;
}

export async function searchDocs(query: string, limit = 5): Promise<DocEntry[]> {
  return rankDocs(await listDocs(), query, limit);
}

/**
 * Markdown (or other published file) URL for a Developer Hub page.
 * `/ftso/overview` and `/ftso/overview.md` both become the `.md` file. `/` becomes `/index.md`.
 * Files that already have an extension (`.yaml`, `.json`) are fetched as-is.
 */
export function docsFileUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error(`Expected an absolute docs URL, got "${input}".`);
  }
  if (url.origin !== DOCS_ORIGIN) throw new Error(`Only ${DOCS_ORIGIN} pages can be fetched.`);

  url.hash = "";
  url.search = "";
  if (url.pathname === "/" || url.pathname === "") url.pathname = "/index.md";
  else if (!/\.[a-z0-9]+$/i.test(url.pathname)) url.pathname = `${url.pathname.replace(/\/+$/, "")}.md`;

  return url.toString();
}

export async function fetchDoc(input: string): Promise<{ url: string; markdown: string }> {
  const url = docsFileUrl(input);
  const res = await fetch(url, {
    headers: { Accept: "text/plain, text/markdown", "User-Agent": "flare-mcp" },
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404) throw new Error(`No docs page at ${url}.`);
  if (!res.ok) throw new Error(`Docs site returned ${res.status} for ${url}.`);

  const markdown = await res.text();
  const type = res.headers.get("content-type") ?? "";
  if (type.includes("text/html") || markdown.startsWith("<!DOCTYPE") || markdown.startsWith("<html")) {
    throw new Error(`No Markdown page at ${url}.`);
  }
  return { url, markdown };
}
