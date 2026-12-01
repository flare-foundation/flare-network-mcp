import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { handler } from "../format.js";
import { getProposal, listProposals, PROPOSAL_SERIES } from "../governance.js";
import { readAnnotations } from "./common.js";

export function registerGovernanceTools(server: McpServer) {
  server.registerTool(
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
      }),
      annotations: readAnnotations,
    },
    handler(async ({ series, outcome, query }) => {
      let proposals = await listProposals(series);
      if (outcome) proposals = proposals.filter((p) => p.outcome?.toLowerCase() === outcome.toLowerCase());
      if (query) {
        const q = query.toLowerCase();
        proposals = proposals.filter((p) => p.title.toLowerCase().includes(q) || p.id.toLowerCase().includes(q));
      }
      return { count: proposals.length, proposals: proposals.reverse() };
    }),
  );

  server.registerTool(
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
      annotations: readAnnotations,
    },
    handler(async ({ id, includeText = false }) => {
      const { markdown, ...proposal } = await getProposal(id);
      return includeText ? { ...proposal, markdown } : proposal;
    }),
  );
}
