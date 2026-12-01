import { fileURLToPath } from "node:url";
import { type Skill, SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import { nodeSkillFiles } from "@modelcontextprotocol/server/ext/skills/node";

/** A skill's SKILL.md, also served as the prompt of the same name. */
export interface Workflow {
  name: string;
  title: string;
  description: string;
  /** SKILL.md without its frontmatter. */
  body: string;
}

const SKILLS_DIR = fileURLToPath(new URL("../skills", import.meta.url));
const files = nodeSkillFiles(SKILLS_DIR);
const warn = (message: string) => console.error(`Warning: ${message}`);

/** Skills are optional: without the folder the server starts without skills and their prompts. */
async function loadCatalog(): Promise<SkillCatalog | undefined> {
  try {
    return await SkillCatalog.load(files);
  } catch (error) {
    warn(`could not load skills from ${SKILLS_DIR}: ${(error as Error).message}. Skills and their prompts are disabled.`);
  }
}

/** Reads through the catalog's adapter (no symlinks, nothing outside the folder). A failed read only drops this prompt. */
async function toWorkflow({ uri, frontmatter: { name, description } }: Skill): Promise<Workflow[]> {
  try {
    const text = new TextDecoder().decode(await files.read(uri.replace(/^skill:\/\//, "")));
    const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();
    return [{ name, description, title: /^# (.+)$/m.exec(body)?.[1]?.trim() ?? name, body }];
  } catch (error) {
    warn(`skill ${name} is served, but its prompt is disabled: ${(error as Error).message}`);
    return [];
  }
}

export const skillCatalog = await loadCatalog();
export const workflows = (await Promise.all((skillCatalog?.entries ?? []).map(toWorkflow))).flat();
