import type { Heading, Link, Nodes, RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

export interface ParsedSection {
  title: string;
  url: string;
  heading: string[];
  anchor: string;
  level: number;
  body: string;
  words: number;
  excerpt: string;
}

export interface DocHit {
  title: string;
  heading: string[];
  url: string;
  section: string;
  words: number;
  excerpt: string;
}

/** BM25 saturation and length normalization. */
const K1 = 1.2;
const B = 0.75;
const FIELD_WEIGHT = { heading: 3, title: 2, text: 1 } as const;
type Field = keyof typeof FIELD_WEIGHT;
const FIELDS = Object.keys(FIELD_WEIGHT) as Field[];

interface TermField {
  counts: Map<string, number>;
  length: number;
}

interface IndexedSection extends Omit<ParsedSection, "body" | "level"> {
  fields: Record<Field, TermField>;
}

export interface SearchIndex {
  sections: IndexedSection[];
  avgLength: Record<Field, number>;
  /** Number of sections that contain each term, in any field. */
  df: Map<string, number>;
}

const STOP = new Set(
  "a an the of to and or for in on with how does do what is are be this that it as by from at into about when where which who why can your you we our not if then than so its their they them was were will just also only using use used via per each other over under out up down all any both".split(
    " ",
  ),
);

const SLUG_PUNCT = /[ -⁯⸀-⹿\\'"!#$%&()*+,./:;<=>?@[\]^`{|}~]/g;

/** GitHub-style anchor, which is what the Developer Hub writes into its Markdown headings. */
function githubSlug(text: string): string {
  return text.replace(SLUG_PUNCT, "").trim().replace(/\s+/g, "-").toLowerCase();
}

export function renderSection(section: ParsedSection): string {
  const heading = `${"#".repeat(section.level)} ${section.heading.at(-1) ?? section.title}`;
  return section.body ? `${heading}\n\n${section.body}` : heading;
}

const INLINE = new Set(["emphasis", "strong", "delete", "link", "linkReference"]);

/** Readable text of Markdown nodes: no code blocks, HTML, images, or bare URLs. Inline text joins directly; blocks are spaced. */
function textOf(nodes: readonly Nodes[]): string {
  const parts: string[] = [];
  const walk = (node: Nodes): void => {
    if (node.type === "code" || node.type === "html" || node.type === "image" || node.type === "imageReference") return;
    if (node.type === "link" && textOf(node.children) === node.url) return;
    if ("value" in node) parts.push(node.value);
    if ("children" in node) for (const child of node.children) walk(child);
    if (!("value" in node) && !INLINE.has(node.type)) parts.push(" ");
  };
  for (const node of nodes) walk(node);
  return parts.join("").replace(/\s+/g, " ").trim();
}

/** The hub ends each heading with a `[\u{200b}](#id)` link. That id is the published anchor. */
function readHeading(node: Heading) {
  const marker = node.children.find(
    (child): child is Link => child.type === "link" && child.url.startsWith("#") && textOf(child.children) === "\u{200b}",
  );
  const text = textOf(node.children.filter((child) => child !== marker));
  if (!text || !node.position) return;
  return {
    depth: node.depth,
    text,
    anchor: marker?.url.slice(1),
    start: node.position.start.offset ?? 0,
    end: node.position.end.offset ?? 0,
  };
}

/** Unique on the page, like GitHub: `example`, `example-1`, `example-2`. */
function claimAnchor(text: string, explicit: string | undefined, used: Set<string>): string {
  const base = githubSlug(text) || explicit || "section";
  let anchor = explicit || base;
  for (let n = 1; used.has(anchor); n++) anchor = `${base}-${n}`;
  used.add(anchor);
  return anchor;
}

/** Split one Markdown page into sections, one per heading. Anchors prefer the explicit `#id` the hub publishes. */
export function parseDocSections(markdown: string, page: { title: string; url: string }): ParsedSection[] {
  const md = markdown.replace(/^﻿/, "").replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/, "");
  const groups: { heading?: ReturnType<typeof readHeading>; nodes: RootContent[] }[] = [{ nodes: [] }];
  for (const node of fromMarkdown(md, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }).children) {
    const heading = node.type === "heading" ? readHeading(node) : undefined;
    if (heading) groups.push({ heading, nodes: [] });
    else groups[groups.length - 1].nodes.push(node);
  }

  const title = page.title.trim();
  const name = title || "Overview";
  const used = new Set<string>();
  const stack: { depth: number; text: string }[] = [];
  return groups.flatMap(({ heading, nodes }, i): ParsedSection[] => {
    const body = md.slice(heading?.end ?? 0, groups[i + 1]?.heading?.start ?? md.length).trim();
    const text = textOf(nodes);
    const counts = {
      words: text ? text.split(" ").length : 0,
      excerpt: text.length <= 320 ? text : `${text.slice(0, 320).replace(/\s+\S*$/, "")}...`,
    };
    if (!heading) {
      // Text before the first heading. On a page without headings it is the whole page.
      if (!body || (groups.length > 1 && !text)) return [];
      return [{ title: name, url: page.url, heading: [name], anchor: claimAnchor(name, undefined, used), level: 1, body, ...counts }];
    }
    while (stack.length > 0 && stack[stack.length - 1].depth >= heading.depth) stack.pop();
    stack.push(heading);
    const path = stack.map((item) => item.text);
    return [
      {
        title: title || path[0],
        url: page.url,
        heading: path.length > 1 && path[0].toLowerCase() === title.toLowerCase() ? path.slice(1) : path,
        anchor: claimAnchor(heading.text, heading.anchor, used),
        level: heading.depth,
        body,
        ...counts,
      },
    ];
  });
}

/** Light suffix stripping. The stem only has to match itself, so `delegat` is fine. */
function stem(token: string): string {
  if (token.endsWith("ss")) return token;
  for (const suffix of ["ing", "ed", "es", "s"]) {
    if (token.endsWith(suffix) && token.length - suffix.length > 2) return token.slice(0, -suffix.length);
  }
  return token;
}

/** `ftsov2` is also `ftso`, so a query for the protocol matches the versioned page title. */
function expandVersion(token: string): string[] {
  const version = /^([a-z]{2,})v\d+$/.exec(token);
  return version ? [token, version[1]] : [token];
}

function tokens(value: string): string[] {
  const keep = (token: string) => token.length > 1 && !STOP.has(token);
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(keep)
    .map(stem)
    .filter(keep)
    .flatMap(expandVersion)
    .filter(keep);
}

function termField(value: string): TermField {
  const terms = tokens(value);
  const counts = new Map<string, number>();
  for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + 1);
  return { counts, length: terms.length };
}

export function buildSearchIndex(parsed: readonly ParsedSection[]): SearchIndex {
  const df = new Map<string, number>();
  const sections = parsed.map(({ body, level: _level, ...section }): IndexedSection => {
    const fields = { heading: termField(section.heading.join(" ")), title: termField(section.title), text: termField(body) };
    for (const term of new Set(FIELDS.flatMap((field) => [...fields[field].counts.keys()]))) df.set(term, (df.get(term) ?? 0) + 1);
    return { ...section, fields };
  });
  const n = sections.length || 1;
  const avg = (field: Field) => sections.reduce((sum, section) => sum + section.fields[field].length, 0) / n;
  return { sections, avgLength: { heading: avg("heading"), title: avg("title"), text: avg("text") }, df };
}

function bm25(section: IndexedSection, query: readonly string[], index: SearchIndex): number {
  const n = index.sections.length;
  let score = 0;
  for (const term of query) {
    let tf = 0;
    for (const field of FIELDS) {
      const { counts, length } = section.fields[field];
      const count = counts.get(term) ?? 0;
      if (count === 0) continue;
      const avg = index.avgLength[field];
      const effective = field === "text" ? Math.max(length, avg) : length;
      tf += FIELD_WEIGHT[field] * (count / (1 - B + B * (effective / avg)));
    }
    if (tf === 0) continue;
    const df = index.df.get(term) ?? 0;
    score += Math.log(1 + (n - df + 0.5) / (df + 0.5)) * ((tf * (K1 + 1)) / (tf + K1));
  }
  return score;
}

export function rankSections(index: SearchIndex, query: string, limit: number): DocHit[] {
  const terms = [...new Set(tokens(query))];
  return index.sections
    .map((section) => ({ section, score: bm25(section, terms, index) }))
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score || a.section.words - b.section.words || a.section.url.localeCompare(b.section.url))
    .slice(0, limit)
    .map(({ section: { title, heading, url, anchor, words, excerpt } }) => ({
      title,
      heading: [...heading],
      url: `${url}#${encodeURIComponent(anchor)}`,
      section: anchor,
      words,
      excerpt,
    }));
}
