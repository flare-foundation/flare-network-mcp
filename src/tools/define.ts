import type { CallToolResult, ServerContext, ToolAnnotations } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { fail, toJson } from "../core/format.js";
import { instrument } from "../core/metrics.js";

type Wire<T> = T extends string
  ? T | bigint
  : T extends readonly (infer U)[]
    ? readonly Wire<U>[]
    : T extends object
      ? { [K in keyof T]: Wire<T[K]> }
      : T;

type ToolConfig = { title: string; description: string; inputSchema: z.ZodType; outputSchema: z.ZodObject; annotations: ToolAnnotations };

/** Built once per process. createServer() registers every definition on each per-request server. */
export type ToolList = { name: string; config: ToolConfig; handler: (args: unknown, ctx: ServerContext) => Promise<CallToolResult> }[];

/** The schema with its JSON Schema conversion cached, so tools/list does not convert it again on every request. */
function cachedJsonSchema<S extends z.ZodType>(schema: S): S {
  const std = schema["~standard"];
  const cache = new Map<string, unknown>();
  const convert = (io: "input" | "output") => (options: Parameters<typeof std.jsonSchema.input>[0]) => {
    const key = `${io}:${options.target}`;
    if (!cache.has(key)) cache.set(key, std.jsonSchema[io](options));
    return cache.get(key) as Record<string, unknown>;
  };
  return Object.create(schema, { "~standard": { value: { ...std, jsonSchema: { input: convert("input"), output: convert("output") } } } });
}

/**
 * Defines a tool. The result goes out twice, as the MCP spec recommends: as compact JSON text, and as
 * `structuredContent` parsed through `outputSchema` (which drops fields the schema does not list). Bigints become
 * decimal strings. A thrown error becomes a tool error. `fn` also gets the request's abort signal, which fires when the
 * client disconnects.
 *
 * Some fields come from outside services (explorer, P-chain API, DA Layer, verifier). If one of them changes shape,
 * the result no longer matches `outputSchema`, and the SDK would reject it. Instead the data is still returned as
 * text, marked as a tool error (the SDK checks only successful results against the schema). The mismatch is recorded
 * as a ZodError in traces and metrics, and logged, so the schema can be fixed.
 */
export function defineTool<I extends z.ZodType, O extends z.ZodObject>(
  tools: ToolList,
  name: string,
  config: { title: string; description: string; inputSchema: I; outputSchema: O; annotations: ToolAnnotations },
  fn: (args: z.output<I>, signal?: AbortSignal) => Promise<Wire<z.input<O>>>,
) {
  const run = instrument(name, async (args: z.output<I>, ctx): Promise<CallToolResult> => {
    // The text is the full result, so test:e2e can spot a returned field the schema leaves out.
    const text = toJson(await fn(args, ctx.mcpReq?.signal), 0);
    const parsed = config.outputSchema.safeParse(JSON.parse(text));
    if (parsed.success) return { content: [{ type: "text", text }], structuredContent: parsed.data };

    const issues = parsed.error.issues.slice(0, 5).map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
    console.error(JSON.stringify({ level: "warn", msg: "output_schema_mismatch", tool: name, issues }));
    const fallback: CallToolResult = {
      content: [
        { type: "text", text },
        { type: "text", text: `The data above is complete, but it does not match this tool's output schema (${issues.join("; ")}).` },
      ],
      isError: true,
    };
    // Thrown so instrument() records the call as a ZodError; the handler below still returns the data.
    throw Object.assign(parsed.error, { fallback });
  });
  tools.push({
    name,
    config: { ...config, inputSchema: cachedJsonSchema(config.inputSchema), outputSchema: cachedJsonSchema(config.outputSchema) },
    handler: (args, ctx) =>
      run(args as z.output<I>, ctx).catch((error: unknown) => (error as { fallback?: CallToolResult }).fallback ?? fail(error)),
  });
}
