import { createHash } from "node:crypto";
import {
  buildSearchIndex,
  parseDocSections,
  rankSections,
  renderSection,
  sectionLink,
  type DocHit,
  type SearchIndex,
} from "./docs-search.js";

/**
 * Flare Developer Hub pages, read live from the static site (https://dev.flare.network).
 * llms.txt lists the pages. Search fetches each Markdown page, splits it into sections, and ranks those
 * sections. The section index is kept until llms.txt changes or it is older than ten minutes.
 * Each search revalidates llms.txt (If-None-Match, plus a content hash when the body is returned).
 * Fetching a page always reads the current Markdown, and can return one section.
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

/** Page URL with no `.md` suffix and no hash. `/index.md` is the site root. */
export function pageUrl(input: string): string {
  const url = new URL(input);
  url.hash = "";
  url.search = "";
  url.pathname = url.pathname.replace(/\.md$/i, "");
  if (url.pathname.endsWith("/index")) url.pathname = url.pathname.slice(0, -"/index".length) || "/";
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, "");
  if (url.pathname === "") url.pathname = "/";
  return url.toString();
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

const INDEX_TTL_MS = 10 * 60 * 1000;
const FETCH_CONCURRENCY = 8;
const FETCH_RETRIES = 5;

interface SectionCache {
  hash: string;
  builtAt: number;
  index: SearchIndex;
}

let sectionCache: SectionCache | undefined;
let sectionInFlight: Promise<SearchIndex> | undefined;

const isMarkdownPage = (url: string) => !/\.(ya?ml|json|xml|txt|png|jpe?g|gif|svg|webp)$/i.test(new URL(url).pathname);

async function mapPool<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await fn(items[index], index);
    }
  };
  const workers = Math.min(limit, items.length);
  if (workers > 0) await Promise.all(Array.from({ length: workers }, () => worker()));
  return out;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchMarkdown(url: string): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      headers: { Accept: "text/plain, text/markdown", "User-Agent": "flare-mcp" },
      signal: AbortSignal.timeout(15_000),
    });
    if ((res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) && attempt < FETCH_RETRIES) {
      await res.body?.cancel()?.catch(() => undefined);
      const retryAfter = Number(res.headers.get("retry-after"));
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 8_000) : 500 * 2 ** attempt);
      continue;
    }
    if (res.status === 404) throw new Error(`No docs page at ${url}.`);
    if (!res.ok) throw new Error(`Docs site returned ${res.status} for ${url}.`);

    const markdown = await res.text();
    const type = res.headers.get("content-type") ?? "";
    if (type.includes("text/html") || markdown.startsWith("<!DOCTYPE") || markdown.startsWith("<html")) {
      throw new Error(`No Markdown page at ${url}.`);
    }
    return markdown;
  }
}

async function buildSectionIndex(entries: readonly DocEntry[]): Promise<SearchIndex> {
  const pages = entries.filter((entry) => isMarkdownPage(entry.url));
  let failed = 0;
  const parsed = (
    await mapPool(pages, FETCH_CONCURRENCY, async (page) => {
      try {
        const markdown = await fetchMarkdown(docsFileUrl(page.url));
        return parseDocSections(markdown, { title: page.title, url: pageUrl(page.url) });
      } catch {
        failed += 1;
        return [];
      }
    })
  ).flat();
  // A rate limit would otherwise cache a partial index for ten minutes.
  if (failed > 15 || parsed.length === 0) {
    throw new Error(`Could not read Flare Developer Hub pages to build the search index (${failed} failed).`);
  }
  return buildSearchIndex(parsed);
}

async function loadSectionIndex(): Promise<SearchIndex> {
  const entries = await listDocs();
  const hash = indexCache?.hash ?? "";
  if (sectionCache && sectionCache.hash === hash && Date.now() - sectionCache.builtAt < INDEX_TTL_MS) return sectionCache.index;
  try {
    const index = await buildSectionIndex(entries);
    sectionCache = { hash, builtAt: Date.now(), index };
    return index;
  } catch (error) {
    if (sectionCache) return sectionCache.index;
    throw error;
  }
}

async function sectionIndex(): Promise<SearchIndex> {
  if (sectionInFlight) return sectionInFlight;
  const pending = loadSectionIndex();
  sectionInFlight = pending;
  pending.finally(() => {
    if (sectionInFlight === pending) sectionInFlight = undefined;
  });
  return pending;
}

export async function searchDocs(query: string, limit = 5): Promise<DocHit[]> {
  return rankSections(await sectionIndex(), query, limit);
}

export interface FetchedDoc {
  url: string;
  markdown: string;
  section?: string;
  heading?: string[];
  words?: number;
}

function docsTarget(input: string, section?: string): { fileUrl: string; pageUrl: string; section?: string } {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error(`Expected an absolute docs URL, got "${input}".`);
  }
  const hash = decodeURIComponent(url.hash.replace(/^#/, ""));
  return { fileUrl: docsFileUrl(input), pageUrl: pageUrl(docsFileUrl(input)), section: section?.replace(/^#/, "") || hash || undefined };
}

/** Fetch one page, or one section when `section` or a `#anchor` is set. */
export async function fetchDoc(input: string, section?: string): Promise<FetchedDoc> {
  const target = docsTarget(input, section);
  const markdown = await fetchMarkdown(target.fileUrl);
  if (!target.section) return { url: target.fileUrl, markdown };

  const title = indexCache?.entries.find((entry) => pageUrl(entry.url) === target.pageUrl)?.title ?? "";
  const sections = parseDocSections(markdown, { title, url: target.pageUrl });
  const wanted = target.section.toLowerCase();
  const found = sections.find((entry) => entry.anchor.toLowerCase() === wanted);
  if (!found) {
    const anchors = sections
      .map((entry) => entry.anchor)
      .slice(0, 24)
      .join(", ");
    throw new Error(`No section "${target.section}" on ${target.pageUrl}.${anchors ? ` Sections include: ${anchors}` : ""}`);
  }
  return {
    url: sectionLink(target.pageUrl, found.anchor),
    section: found.anchor,
    heading: found.heading,
    words: found.words,
    markdown: renderSection(found),
  };
}
