import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { recordBlocked } from "../core/metrics.js";
import {
  buildSearchIndex,
  parseDocSections,
  rankSections,
  renderSection,
  type DocHit,
  type ParsedSection,
  type SearchIndex,
} from "./docs-search.js";

export const DOCS_ORIGIN = "https://dev.flare.network";
const INDEX_URL = `${DOCS_ORIGIN}/llms.txt`;

const INDEX_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_CONCURRENCY = 8;
const FETCH_RETRIES = 3;
const MAX_RETRY_WAIT_MS = 60_000;
const DOCS_FETCH_MAX_WAIT_MS = 20_000;
const REBUILD_BACKOFF_MS = 5 * 60 * 1000;
const RETRY_STATUS = new Set([429, 502, 503, 504]);

interface DocEntry {
  title: string;
  url: string;
}

let indexCache: { hash: string; etag?: string; entries: DocEntry[] } | undefined;
let sectionCache: { hash: string; builtAt: number; retryAt: number; index: SearchIndex } | undefined;
let resumeAt = 0;

/**
 * Concurrent callers share one load, and the arguments of the first caller. Returning the `.finally()`
 * promise keeps a failure from becoming an unhandled rejection.
 */
function shared<A extends unknown[], T>(load: (...args: A) => Promise<T>): (...args: A) => Promise<T> {
  let pending: Promise<T> | undefined;
  return (...args) =>
    (pending ??= load(...args).finally(() => {
      pending = undefined;
    }));
}

/** Browser URL for a docs file. `/index.md` becomes `/` because URL turns an empty path into `/`. */
function pageUrl(input: string): string {
  const url = new URL(input);
  url.hash = "";
  url.search = "";
  url.pathname = url.pathname
    .replace(/\.md$/i, "")
    .replace(/\/index$/, "")
    .replace(/\/+$/, "");
  return url.toString();
}

/**
 * Markdown (or other published file) URL for a Developer Hub page.
 * `/ftso/overview` and `/ftso/overview.md` both become the `.md` file. `/` becomes `/index.md`.
 * Files that already have an extension (`.yaml`, `.json`) are fetched as-is.
 */
function docsFileUrl(input: string): string {
  if (!URL.canParse(input)) throw new Error(`Expected an absolute docs URL, got "${input}".`);
  const url = new URL(input);
  if (url.origin !== DOCS_ORIGIN) {
    recordBlocked("docs_origin");
    throw new Error(`Only ${DOCS_ORIGIN} pages can be fetched.`);
  }
  url.hash = "";
  url.search = "";
  if (url.pathname === "/") url.pathname = "/index.md";
  else if (!/\.[a-z0-9]+$/i.test(url.pathname)) url.pathname = `${url.pathname.replace(/\/+$/, "")}.md`;
  return url.toString();
}

/** Pages linked from llms.txt. The first link to a page wins. */
function parseLlmsTxt(text: string): DocEntry[] {
  const byUrl = new Map<string, DocEntry>();
  for (const [, title, link] of text.matchAll(/^[ \t]*- \[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/gm)) {
    const url = URL.canParse(link) ? pageUrl(link) : "";
    if (url.startsWith(`${DOCS_ORIGIN}/`) && !byUrl.has(url)) byUrl.set(url, { title: title.trim(), url });
  }
  return [...byUrl.values()];
}

/** Revalidate llms.txt. A matching hash or 304 keeps the parsed pages; a new hash replaces them. Any failure keeps the cache. */
const listDocs = shared(async (): Promise<DocEntry[]> => {
  try {
    const res = await fetch(INDEX_URL, {
      headers: {
        Accept: "text/plain",
        "User-Agent": "flare-mcp",
        "Cache-Control": "no-cache",
        ...(indexCache?.etag ? { "If-None-Match": indexCache.etag } : {}),
      },
      redirect: "manual", // a redirect is not ok below, so it is an error
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 304 && indexCache) return indexCache.entries;
    if (!res.ok) throw new Error(`Docs index returned ${res.status} for ${INDEX_URL}.`);

    const text = await res.text();
    const hash = createHash("sha256").update(text).digest("hex");
    const etag = res.headers.get("etag")?.trim() || undefined;
    if (indexCache?.hash === hash) indexCache.etag = etag ?? indexCache.etag;
    else indexCache = { hash, etag, entries: parseLlmsTxt(text) };
    return indexCache.entries;
  } catch (error) {
    if (indexCache) return indexCache.entries;
    throw error;
  }
});

/**
 * `undefined` means 404. Throws instead of waiting longer than `maxWaitMs` for a rate limit to end.
 * A redirect is an error: the origin check in `docsFileUrl` covers only the first URL. Exported for the unit tests.
 */
export async function fetchDocFile(url: string, maxWaitMs = MAX_RETRY_WAIT_MS): Promise<{ text: string; type: string } | undefined> {
  for (let attempt = 0; ; attempt++) {
    const paused = resumeAt - Date.now();
    if (paused > maxWaitMs)
      throw new Error(`The Flare Developer Hub is rate limiting requests. Try again in ${Math.ceil(paused / 1000)} s.`);
    if (paused > 0) await sleep(paused);

    const res = await fetch(url, {
      headers: { Accept: "text/plain, text/markdown", "User-Agent": "flare-mcp" },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    }).catch((error: unknown): undefined => {
      if (attempt >= FETCH_RETRIES) throw error;
    });
    if (res?.ok) return { text: await res.text(), type: res.headers.get("content-type") ?? "" };

    await res?.body?.cancel().catch(() => {});
    if (res && res.status >= 300 && res.status < 400)
      throw new Error(`Docs site redirected ${url} (${res.status}). Redirects are not followed.`);
    if (res?.status === 404) return undefined;
    if (res && (!RETRY_STATUS.has(res.status) || attempt >= FETCH_RETRIES)) throw new Error(`Docs site returned ${res.status} for ${url}.`);
    const wait = Number(res?.headers.get("retry-after")) * 1000 || 500 * 2 ** attempt;
    resumeAt = Math.max(resumeAt, Date.now() + Math.min(wait, MAX_RETRY_WAIT_MS));
  }
}

async function buildSectionIndex(entries: readonly DocEntry[]): Promise<SearchIndex> {
  let failed = 0;
  const pages: ParsedSection[][] = [];
  const queue = entries.entries();
  await Promise.all(
    Array.from({ length: FETCH_CONCURRENCY }, async () => {
      for (const [i, page] of queue) {
        try {
          const file = await fetchDocFile(docsFileUrl(page.url));
          pages[i] = file?.type.startsWith("text/markdown") ? parseDocSections(file.text, page) : [];
        } catch {
          failed += 1;
        }
      }
    }),
  );
  const parsed = pages.flat();
  if (failed > 15 || parsed.length === 0) {
    throw new Error(`Could not read Flare Developer Hub pages to build the search index (${failed} failed).`);
  }
  return buildSearchIndex(parsed);
}

const rebuildSectionIndex = shared(async (entries: readonly DocEntry[], hash: string) => {
  try {
    const index = await buildSectionIndex(entries);
    sectionCache = { hash, builtAt: Date.now(), retryAt: 0, index };
    return index;
  } catch (error) {
    if (sectionCache) sectionCache.retryAt = Date.now() + REBUILD_BACKOFF_MS;
    throw error;
  }
});

/** Only the first search waits for a build. Later ones answer from the cached index while a stale one rebuilds. */
export async function searchDocs(query: string, limit: number): Promise<DocHit[]> {
  const entries = await listDocs();
  const hash = indexCache?.hash ?? "";
  if (!sectionCache) return rankSections(await rebuildSectionIndex(entries, hash), query, limit);

  const stale = sectionCache.hash !== hash || Date.now() - sectionCache.builtAt > INDEX_TTL_MS;
  if (stale && Date.now() >= sectionCache.retryAt) rebuildSectionIndex(entries, hash).catch(() => {});
  return rankSections(sectionCache.index, query, limit);
}

/** A malformed escape such as `#100%` is kept as typed, so the error names the anchor. */
function decodeAnchor(hash: string): string {
  try {
    return decodeURIComponent(hash);
  } catch {
    return hash;
  }
}

/** Fetch one page, or one section when `section` or a `#anchor` is set. */
export async function fetchDoc(input: string, section?: string) {
  const fileUrl = docsFileUrl(input);
  const page = pageUrl(fileUrl);
  const anchor = section?.replace(/^#/, "") || decodeAnchor(new URL(input).hash.slice(1));

  const file = await fetchDocFile(fileUrl, DOCS_FETCH_MAX_WAIT_MS);
  if (!file) throw new Error(`No docs page at ${fileUrl}.`);
  if (file.type.includes("text/html")) throw new Error(`No Markdown page at ${fileUrl}.`);
  if (!anchor) return { url: page, markdown: file.text };

  const title = indexCache?.entries.find((entry) => entry.url === page)?.title ?? "";
  const sections = parseDocSections(file.text, { title, url: page });
  const found = sections.find((entry) => entry.anchor.toLowerCase() === anchor.toLowerCase());
  if (!found) {
    const anchors = sections
      .slice(0, 24)
      .map((entry) => entry.anchor)
      .join(", ");
    throw new Error(`No section "${anchor}" on ${page}.${anchors ? ` Sections include: ${anchors}` : ""}`);
  }
  return {
    url: `${page}#${encodeURIComponent(found.anchor)}`,
    section: found.anchor,
    heading: found.heading,
    words: found.words,
    markdown: renderSection(found),
  };
}
