import { z } from "zod";
import { getProposal, listProposals, PROPOSAL_SERIES } from "../protocols/governance.js";
import { readAnnotations } from "./common.js";
import { defineTool, type ToolList } from "./define.js";

const proposalSummaryOut = z.object({
  id: z.string().describe('Proposal id, e.g. "FIP.16"'),
  series: z.enum(PROPOSAL_SERIES),
  number: z.number(),
  title: z.string(),
  type: z.string().optional(),
  author: z.string().optional(),
  created: z.string().optional(),
  status: z.string().optional().describe("Document status"),
  outcome: z.string().optional().describe("Voting outcome"),
  outcomeDate: z.string().optional(),
  votingLink: z.string().optional(),
  url: z.string().describe("proposals.flare.network page"),
  source: z.string().describe("Markdown source on GitHub"),
});

export function registerGovernanceTools(tools: ToolList) {
  defineTool(
    tools,
    "governance_list_proposals",
    {
      title: "Governance: list proposals",
      description:
        "List Flare governance proposals: FIP (Flare Improvement), SIP (Songbird Improvement) and STP (Songbird Test) from proposals.flare.network, " +
        "with title, created date, document status, voting outcome and links. Filter by series, outcome or a text query.",
      inputSchema: z.object({
        series: z.enum(PROPOSAL_SERIES).optional().describe("Only this series"),
        outcome: z.string().optional().describe('Voting outcome, e.g. "Accepted" or "Rejected" (case-insensitive)'),
        query: z.string().optional().describe('Case-insensitive substring of the title or id, e.g. "inflation" or "FAssets"'),
        limit: z.number().int().min(1).max(200).optional().describe("Max proposals returned, newest first (default 20)"),
      }),
      outputSchema: z.object({
        count: z.number().describe("Proposals returned"),
        total: z.number().describe("Proposals matching the filters"),
        proposals: z.array(proposalSummaryOut).describe("Newest first"),
      }),
      annotations: readAnnotations,
    },
    async ({ series, outcome, query, limit = 20 }) => {
      let proposals = await listProposals(series);
      if (outcome) proposals = proposals.filter((p) => p.outcome?.toLowerCase() === outcome.toLowerCase());
      if (query) {
        const q = query.toLowerCase();
        proposals = proposals.filter((p) => p.title.toLowerCase().includes(q) || p.id.toLowerCase().includes(q));
      }
      const newest = proposals.reverse().slice(0, limit);
      return { count: newest.length, total: proposals.length, proposals: newest };
    },
  );

  defineTool(
    tools,
    "governance_get_proposal",
    {
      title: "Governance: get proposal",
      description:
        'One governance proposal by id ("FIP.16", "SIP.5", "STP.13"): metadata table (type, author, dates, majority/threshold conditions, voting outcome, timeline), ' +
        "brief description, section headings, and optionally the full Markdown text.",
      inputSchema: z.object({
        id: z.string().min(3).describe('Proposal id, e.g. "FIP.16" (also accepts "fip16" or "FIP_16")'),
        includeText: z.boolean().optional().describe("Include the full Markdown text (default false: summary and section headings only)"),
      }),
      outputSchema: proposalSummaryOut.extend({
        fields: z.record(z.string(), z.string()).describe("Metadata table"),
        briefDescription: z.string().optional(),
        sections: z.array(z.string()).describe("Section headings"),
        markdown: z.string().optional().describe("Full text, when includeText is true"),
      }),
      annotations: readAnnotations,
    },
    async ({ id, includeText = false }) => {
      const { markdown, ...proposal } = await getProposal(id);
      return includeText ? { ...proposal, markdown } : proposal;
    },
  );
}
