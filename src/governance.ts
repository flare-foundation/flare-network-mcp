/**
 * Flare governance proposals from github.com/flare-foundation/governance-proposals (published at proposals.flare.network):
 * FIP (Flare Improvement), SIP (Songbird Improvement) and STP (Songbird Test) proposals, one Markdown file each.
 */

export const PROPOSAL_SERIES = ["FIP", "SIP", "STP"] as const;
export type ProposalSeries = (typeof PROPOSAL_SERIES)[number];

const REPO = "flare-foundation/governance-proposals";
const BRANCH = "main";
const RAW_BASE = `https://raw.githubusercontent.com/${REPO}/${BRANCH}`;
const SITE_BASE = "https://proposals.flare.network";

export interface ProposalSummary {
  id: string;
  series: ProposalSeries;
  number: number;
  title: string;
  type?: string;
  author?: string;
  created?: string;
  status?: string;
  outcome?: string;
  outcomeDate?: string;
  votingLink?: string;
  url: string;
  source: string;
}

export interface Proposal extends ProposalSummary {
  fields: Record<string, string>;
  briefDescription?: string;
  sections: string[];
  markdown: string;
}

const CACHE_TTL_MS = 60 * 60 * 1000;

const GITHUB_HEADERS = { Accept: "application/vnd.github+json", "User-Agent": "flare-mcp" };

/** "FIP.16", "fip16", "FIP_16", "fip-16" → { series: "FIP", number: 16 }. */
export function parseProposalId(id: string): { series: ProposalSeries; number: number } {
  const m = /^\s*(FIP|SIP|STP)[\s._-]*0*(\d+)\s*$/i.exec(id);
  if (!m) throw new Error(`Invalid proposal id "${id}". Use e.g. "FIP.16", "SIP.5" or "STP.13".`);
  return { series: m[1].toUpperCase() as ProposalSeries, number: Number(m[2]) };
}

const formatId = (series: string, number: number) => `${series}.${String(number).padStart(2, "0")}`;

let indexCache: { at: number; files: Promise<Array<{ series: ProposalSeries; number: number; path: string }>> } | undefined;

/** Proposal files in the repo, from the GitHub tree API (cached for an hour). */
function listProposalFiles() {
  if (indexCache && Date.now() - indexCache.at < CACHE_TTL_MS) return indexCache.files;
  const files = fetch(`https://api.github.com/repos/${REPO}/git/trees/${BRANCH}?recursive=1`, {
    headers: GITHUB_HEADERS,
    signal: AbortSignal.timeout(15_000),
  })
    .then(async (res) => {
      if (!res.ok) throw new Error(`GitHub API returned ${res.status} listing ${REPO}${res.status === 403 ? " (rate limited)" : ""}.`);
      return (await res.json()) as { tree: Array<{ path: string; type: string }> };
    })
    .then(({ tree }) =>
      tree
        .map((t) => /^(FIP|SIP|STP)\/\1_(\d+)\.md$/.exec(t.path))
        .filter((m): m is RegExpExecArray => m !== null)
        .map((m) => ({ series: m[1] as ProposalSeries, number: Number(m[2]), path: m[0] }))
        .sort((a, b) => PROPOSAL_SERIES.indexOf(a.series) - PROPOSAL_SERIES.indexOf(b.series) || a.number - b.number),
    );
  indexCache = { at: Date.now(), files };
  files.catch(() => (indexCache = undefined));
  return files;
}

const documentCache = new Map<string, { at: number; text: Promise<string> }>();

function fetchDocument(path: string): Promise<string> {
  const cached = documentCache.get(path);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.text;
  const text = fetch(`${RAW_BASE}/${path}`, { signal: AbortSignal.timeout(15_000) }).then(async (res) => {
    if (res.status === 404) throw new Error(`Proposal ${path} does not exist.`);
    if (!res.ok) throw new Error(`GitHub returned ${res.status} for ${path}.`);
    return res.text();
  });
  documentCache.set(path, { at: Date.now(), text });
  text.catch(() => documentCache.delete(path));
  return text;
}

/** Inline Markdown → plain text: links keep their label, emphasis and <br> are dropped. */
const plain = (s: string) =>
  s
    .replace(/<br\s*\/?>/gi, "; ")
    .replace(/\[([^\]]*)\]\[[^\]]*\]|\[([^\]]*)\]\([^)]*\)/g, (_m, a, b) => a ?? b)
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** Parses the front matter, the metadata table under the title, the brief description and the section headings. */
export function parseProposal(series: ProposalSeries, number: number, path: string, markdown: string): Proposal {
  const body = markdown.replace(/^---\n[\s\S]*?\n---\n/, "");
  const heading = /^#\s+(.+)$/m.exec(body)?.[1].trim() ?? formatId(series, number);
  const title = heading.replace(/^(FIP|SIP|STP)\.\d+:\s*/, "");

  const fields: Record<string, string> = {};
  let votingLinkRef: string | undefined;
  // Only the metadata table right under the title: later tables are templates or revision histories.
  const lines = body.split("\n");
  const start = lines.findIndex((l) => l.startsWith("|"));
  const end = start < 0 ? -1 : lines.findIndex((l, i) => i > start && !l.startsWith("|"));
  for (const line of start < 0 ? [] : lines.slice(start, end < 0 ? undefined : end)) {
    const row = /^\|\s*([^|]+?)\s*\|\s*(.+?)\s*\|\s*$/.exec(line);
    if (!row || /^:?-+/.test(row[1])) continue;
    if (row[1] === "Voting Outcome") votingLinkRef = /\]\[([^\]]+)\]/.exec(row[2])?.[1];
    fields[row[1]] = plain(row[2]);
  }
  const linkDefinitions = new Map([...body.matchAll(/^\[([^\]]+)\]:\s*(\S+)/gm)].map((m) => [m[1], m[2]]));
  const outcome = fields["Voting Outcome"];
  const outcomeMatch = outcome ? /^(\w+)(?:\s+on\s+(.+))?$/.exec(outcome) : null;

  const brief = /^##\s+(?:1\.\s*)?Brief Description\s*\n([\s\S]*?)(?=^##\s)/m.exec(body + "\n## ")?.[1];
  const briefDescription = brief
    ?.split(/\n\s*\n/)
    .map((p) => plain(p))
    .find((p) => p.length > 0);

  return {
    id: formatId(series, number),
    series,
    number,
    title,
    type: fields.Type,
    author: fields.Author,
    created: fields.Created,
    status: fields["Document Status"],
    outcome: outcomeMatch?.[1] ?? outcome,
    outcomeDate: outcomeMatch?.[2],
    votingLink: votingLinkRef ? linkDefinitions.get(votingLinkRef) : undefined,
    url: `${SITE_BASE}/${series}/${series}_${number}.html`,
    source: `https://github.com/${REPO}/blob/${BRANCH}/${path}`,
    fields,
    briefDescription,
    sections: [...body.matchAll(/^##\s+(.+)$/gm)].map((m) => m[1].trim()),
    markdown: body.trim(),
  };
}

export async function getProposal(id: string): Promise<Proposal> {
  const { series, number } = parseProposalId(id);
  const path = `${series}/${series}_${number}.md`;
  return parseProposal(series, number, path, await fetchDocument(path));
}

/** Every proposal's metadata. Documents are fetched from raw.githubusercontent.com (not rate limited) and cached. */
export async function listProposals(series?: ProposalSeries): Promise<ProposalSummary[]> {
  const files = (await listProposalFiles()).filter((f) => !series || f.series === series);
  return Promise.all(
    files.map(async (f) => {
      const {
        fields: _f,
        briefDescription: _b,
        sections: _s,
        markdown: _m,
        ...summary
      } = parseProposal(f.series, f.number, f.path, await fetchDocument(f.path));
      return summary;
    }),
  );
}
