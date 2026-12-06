import type { McpServer, GetPromptResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { DEFAULT_NETWORK } from "../core/config.js";
import { workflows } from "./skills.js";

const networkArg = z.string().optional().describe(`flare (mainnet), coston2, songbird or coston. Default ${DEFAULT_NETWORK}.`);

const user = (lines: string[]): GetPromptResult => ({
  messages: [{ role: "user", content: { type: "text", text: lines.join("\n") } }],
});

const given = (label: string, value?: string) => (value ? `${label}: ${value}` : `${label}: ask me`);

/** Prompt arguments of each skill (besides network), in the order they are shown. */
const WORKFLOW_ARGS: Record<string, Record<string, { label: string; describe: string }>> = {
  "mint-fxrp": {
    recipient: { label: "Recipient on Flare", describe: "Flare address that receives the FXRP" },
    amount: { label: "Net FXRP amount", describe: 'Net FXRP amount to receive, e.g. "100"' },
  },
  "redeem-fxrp": {
    address: { label: "Flare address holding FXRP", describe: "Flare address holding the FXRP" },
    amount: { label: "Amount", describe: 'FXRP amount to redeem, e.g. "25" (or "all")' },
    xrplAddress: { label: "XRPL payout address", describe: "XRPL r-address that receives the XRP" },
  },
  "delegate-and-claim": {
    address: { label: "Address", describe: "Flare address that delegates and owns the rewards" },
  },
  "choose-validator": {
    amount: { label: "Amount", describe: 'FLR you plan to stake, e.g. "50000"' },
    days: { label: "Duration in days", describe: "Planned staking duration in days" },
  },
};

/** Each skill is also a prompt whose text is its SKILL.md. Registering a prompt name twice throws, so later duplicates are skipped. */
const taken = new Set<string>();
const workflowPrompts = workflows.filter(({ name }) => {
  if (!taken.has(name)) {
    taken.add(name);
    return true;
  }
  console.error(`Warning: skill ${name} is served as a skill only; a prompt with that name already exists.`);
  return false;
});

export const PROMPT_NAMES = workflowPrompts.map((workflow) => workflow.name);

/** Guided multi-step workflows, exposed as MCP prompts (slash commands in most clients). */
export function registerPrompts(server: McpServer) {
  for (const workflow of workflowPrompts) {
    const args = Object.entries(WORKFLOW_ARGS[workflow.name] ?? {});
    server.registerPrompt(
      workflow.name,
      {
        title: workflow.title,
        description: workflow.description,
        argsSchema: z.object({
          network: networkArg,
          ...Object.fromEntries(args.map(([key, arg]) => [key, z.string().optional().describe(arg.describe)])),
        }),
      },
      (values: Record<string, string | undefined>) =>
        user([
          "Follow this workflow for me. Use the values below and ask me only for those marked 'ask me'.",
          given("Network", values.network ?? DEFAULT_NETWORK),
          ...args.map(([key, arg]) => given(arg.label, values[key])),
          "",
          workflow.body,
        ]),
    );
  }
}
