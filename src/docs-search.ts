/**
 * Section search over Flare Developer Hub Markdown.
 * BM25F ranks three fields: heading path (weight 3), page title (weight 2), section text (weight 1).
 */

export interface ParsedSection {
  title: string;
  /** Page URL without a hash. */
  url: string;
  /** Ancestor headings. A leading heading that repeats the page title is left off when deeper headings follow. */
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
  /** Page URL with a #anchor. */
  url: string;
  section: string;
  words: number;
  excerpt: string;
}

interface TermField {
  counts: Map<string, number>;
  length: number;
}

interface IndexedSection {
  title: string;
  heading: string[];
  url: string;
  anchor: string;
  words: number;
  excerpt: string;
  headingField: TermField;
  titleField: TermField;
  textField: TermField;
}

export interface SearchIndex {
  sections: IndexedSection[];
  avgHeading: number;
  avgTitle: number;
  avgText: number;
  df: Map<string, number>;
}

/** BM25 saturation and length normalization. */
const K1 = 1.2;
const B = 0.75;
const FIELD_WEIGHT = { heading: 3, title: 2, text: 1 } as const;

const STOP = new Set(
  `a an the of to and or for in on with how does do what is are be this that it as by from at into about when where which who why can your you we our not if then than so its their they them was were will just also only using use used via per each other over under out up down all any both`.split(
    " ",
  ),
);

const SLUG_PUNCT = /[\u2000-\u206F\u2E00-\u2E7F\\'"!#$%&()*+,./:;<=>?@[\]^`{|}~]/g;
const HEADING_LINE = /^(?: {0,3})(#{1,6})[ \t]+(.+?)\s*$/;
const FENCE = /^(?: {0,3})```/;

/** GitHub-style anchor, which is what the Developer Hub writes into its Markdown headings. */
export function githubSlug(text: string): string {
  return text.replace(SLUG_PUNCT, "").trim().replace(/\s+/g, "-").toLowerCase();
}

export function sectionLink(page: string, anchor: string): string {
  const url = new URL(page);
  url.hash = anchor;
  return url.toString();
}

export function renderSection(section: ParsedSection): string {
  const title = section.heading[section.heading.length - 1] ?? section.title;
  const heading = `${"#".repeat(section.level)} ${title}`;
  return section.body ? `${heading}\n\n${section.body}` : heading;
}

function stripAnchorMarkup(raw: string): { text: string; anchor?: string } {
  const marker = /\[\u200b\]\(#([^\s)]+)/.exec(raw);
  const text = (marker ? raw.slice(0, marker.index) : raw).replace(/\s+#+$/, "").trim();
  return { text, anchor: marker?.[1] };
}

function plainHeading(text: string): string {
  return text
    .replace(/!\[[^\]]*]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
    .replace(/\\([\\`*_{}[\]()#+\-.!])/g, "$1")
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function parseHeading(line: string): { level: number; text: string; anchor?: string } | undefined {
  const match = HEADING_LINE.exec(line);
  if (!match) return;
  const { text: raw, anchor } = stripAnchorMarkup(match[2].trim());
  const text = plainHeading(raw);
  if (!text) return;
  return { level: match[1].length, text, anchor };
}

/** Drop component markup. Fenced code is left in place so identifiers stay searchable. */
function stripJsx(text: string): string {
  return text.replace(/<[A-Z][\s\S]*?\/>/g, " ").replace(/<\/?[A-Za-z][^>\n]*>/g, " ");
}

/** Prose for excerpts and word counts: no code, markup, or link URLs. */
function prose(body: string): string {
  return stripJsx(body)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[`*_~>#|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function wordCount(body: string): number {
  const text = prose(body);
  return text ? text.split(" ").length : 0;
}

function excerptOf(body: string): string {
  const text = prose(body);
  const max = 320;
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > 160 ? cut.slice(0, space) : cut).trim()}...`;
}

function claimAnchor(text: string, explicit: string | undefined, used: Set<string>): string {
  const preferred = explicit || githubSlug(text) || "section";
  if (!used.has(preferred)) {
    used.add(preferred);
    return preferred;
  }
  const base = githubSlug(text) || preferred;
  let n = 1;
  while (used.has(`${base}-${n}`)) n += 1;
  const next = `${base}-${n}`;
  used.add(next);
  return next;
}

function finish(section: Omit<ParsedSection, "words" | "excerpt">): ParsedSection {
  return { ...section, words: wordCount(section.body), excerpt: excerptOf(section.body) };
}

/** Split one Markdown page into sections. Anchors prefer the explicit `#id` the hub publishes. */
export function parseDocSections(markdown: string, page: { title: string; url: string }): ParsedSection[] {
  const lines = markdown.replace(/^\uFEFF/, "").split(/\r?\n/);
  let start = 0;
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
    if (end > 0) start = end + 1;
  }

  const title = page.title.trim();
  const sections: ParsedSection[] = [];
  const used = new Set<string>();
  const stack: { level: number; text: string }[] = [];
  const preamble: string[] = [];
  let body: string[] | undefined;
  let fence = false;
  let openAnchor = "";
  let openLevel = 1;

  const closeOpen = () => {
    if (!body) return;
    const heading = stack.map((item) => item.text);
    const display = title && heading.length > 1 && heading[0].toLowerCase() === title.toLowerCase() ? heading.slice(1) : heading;
    sections.push(
      finish({
        title: title || heading[0] || page.url,
        url: page.url,
        heading: display.length ? display : heading,
        anchor: openAnchor,
        level: openLevel,
        body: body.join("\n").trim(),
      }),
    );
    body = undefined;
  };

  for (const line of lines.slice(start)) {
    if (FENCE.test(line)) {
      fence = !fence;
      if (body) body.push(line);
      else preamble.push(line);
      continue;
    }
    if (!fence) {
      const heading = parseHeading(line);
      if (heading) {
        if (body) closeOpen();
        else if (preamble.length) {
          const intro = preamble.join("\n").trim();
          if (wordCount(intro) > 0) {
            const anchor = claimAnchor(title || "overview", undefined, used);
            sections.push(
              finish({
                title: title || "Overview",
                url: page.url,
                heading: [title || "Overview"],
                anchor,
                level: 1,
                body: intro,
              }),
            );
          }
          preamble.length = 0;
        }
        while (stack.length > 0 && stack[stack.length - 1].level >= heading.level) stack.pop();
        stack.push({ level: heading.level, text: heading.text });
        openAnchor = claimAnchor(heading.text, heading.anchor, used);
        openLevel = heading.level;
        body = [];
        continue;
      }
    }
    if (body) body.push(line);
    else preamble.push(line);
  }
  if (body) closeOpen();

  if (!sections.length) {
    const rest = [...preamble, ...(body ?? [])].join("\n").trim();
    if (rest) {
      sections.push(
        finish({
          title: title || page.url,
          url: page.url,
          heading: [title || "Overview"],
          anchor: claimAnchor(title || "overview", undefined, used),
          level: 1,
          body: rest,
        }),
      );
    }
  }
  return sections;
}

function stem(token: string): string {
  if (token.length > 5 && token.endsWith("ing")) {
    const next = token.slice(0, -3);
    if (next.length > 2) return next;
  }
  if (token.length > 4 && token.endsWith("ed")) {
    const next = token.slice(0, -2);
    if (next.length > 2) return next;
  }
  if (token.length > 4 && token.endsWith("es")) {
    const next = token.slice(0, -2);
    if (next.length > 2) return next;
  }
  if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss")) {
    const next = token.slice(0, -1);
    if (next.length > 2) return next;
  }
  return token;
}

/** `ftsov2` is also `ftso`, so a query for the protocol matches the versioned page title. */
function expandToken(token: string): string[] {
  const version = /^([a-z]{2,})v\d+$/.exec(token);
  return version && version[1] !== token ? [token, version[1]] : [token];
}

function tokens(value: string): string[] {
  const out: string[] = [];
  for (const raw of value.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length <= 1 || STOP.has(raw)) continue;
    const token = stem(raw);
    if (token.length <= 1 || STOP.has(token)) continue;
    for (const part of expandToken(token)) {
      if (part.length > 1 && !STOP.has(part)) out.push(part);
    }
  }
  return out;
}

function termField(value: string): TermField {
  const counts = new Map<string, number>();
  let length = 0;
  for (const token of tokens(value)) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
    length += 1;
  }
  return { counts, length };
}

function fieldTerms(field: TermField): string[] {
  return [...field.counts.keys()];
}

export function buildSearchIndex(parsed: readonly ParsedSection[]): SearchIndex {
  const headingField = parsed.map((section) => termField(section.heading.join(" ")));
  const titleField = parsed.map((section) => termField(section.title));
  const textField = parsed.map((section) => termField(stripJsx(section.body)));
  const df = new Map<string, number>();
  let headingLen = 0;
  let titleLen = 0;
  let textLen = 0;

  for (let i = 0; i < parsed.length; i++) {
    headingLen += headingField[i].length;
    titleLen += titleField[i].length;
    textLen += textField[i].length;
    const seen = new Set<string>([...fieldTerms(headingField[i]), ...fieldTerms(titleField[i]), ...fieldTerms(textField[i])]);
    for (const term of seen) df.set(term, (df.get(term) ?? 0) + 1);
  }

  const n = parsed.length || 1;
  const sections: IndexedSection[] = parsed.map((section, i) => ({
    title: section.title,
    heading: section.heading,
    url: section.url,
    anchor: section.anchor,
    words: section.words,
    excerpt: section.excerpt,
    headingField: headingField[i],
    titleField: titleField[i],
    textField: textField[i],
  }));

  return {
    sections,
    avgHeading: headingLen / n,
    avgTitle: titleLen / n,
    avgText: textLen / n,
    df,
  };
}

function idf(df: number, n: number): number {
  return Math.log(1 + (n - df + 0.5) / (df + 0.5));
}

function saturatedTf(count: number, length: number, avg: number, floorAtAverage = false): number {
  if (count === 0) return 0;
  // Body text shorter than the average is scored as average length, so a one-line card
  // does not outrank the page that actually explains the term.
  const effective = floorAtAverage && avg > 0 ? Math.max(length, avg) : length;
  const norm = 1 - B + B * (avg > 0 ? effective / avg : 1);
  return count / norm;
}

function bm25(section: IndexedSection, query: readonly string[], index: SearchIndex): number {
  const n = index.sections.length;
  let score = 0;
  for (const term of query) {
    const docs = index.df.get(term) ?? 0;
    if (docs === 0) continue;
    const tf =
      FIELD_WEIGHT.heading * saturatedTf(section.headingField.counts.get(term) ?? 0, section.headingField.length, index.avgHeading) +
      FIELD_WEIGHT.title * saturatedTf(section.titleField.counts.get(term) ?? 0, section.titleField.length, index.avgTitle) +
      FIELD_WEIGHT.text * saturatedTf(section.textField.counts.get(term) ?? 0, section.textField.length, index.avgText, true);
    if (tf === 0) continue;
    score += idf(docs, n) * ((tf * (K1 + 1)) / (tf + K1));
  }
  return score;
}

export function rankSections(index: SearchIndex, query: string, limit: number): DocHit[] {
  const lexical = [...new Set(tokens(query))];
  if (lexical.length === 0) return [];

  const ranked = index.sections
    .map((section) => ({ section, score: bm25(section, lexical, index) }))
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score || a.section.words - b.section.words || a.section.url.localeCompare(b.section.url));

  return ranked.slice(0, limit).map(({ section }) => ({
    title: section.title,
    heading: [...section.heading],
    url: sectionLink(section.url, section.anchor),
    section: section.anchor,
    words: section.words,
    excerpt: section.excerpt,
  }));
}
