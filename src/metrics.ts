import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type Attributes, metrics, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";

const meter = metrics.getMeter("flare-mcp");
const tracer = trace.getTracer("flare-mcp");

const operationDuration = meter.createHistogram("mcp.server.operation.duration", {
  unit: "s",
  advice: { explicitBucketBoundaries: [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 30, 60, 120, 300] },
});
const sessions = meter.createCounter("mcp.sessions", { description: "MCP initialize requests by client name" });

const NETWORKS = new Set(["flare", "coston2", "songbird", "coston"]);
const MAX_CLIENTS = 50;
const clients = new Set<string>();

export function recordSession(name: unknown) {
  let client = typeof name === "string" && name ? name.slice(0, 40) : "unknown";
  if (!clients.has(client)) {
    if (clients.size < MAX_CLIENTS) clients.add(client);
    else client = "other";
  }
  sessions.add(1, { client });
}

export function instrumentTools(server: McpServer) {
  const register = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: never, cb: (...args: unknown[]) => unknown) =>
    register(name, config, ((...args: unknown[]) => {
      // Tools with an input schema get (args, extra), the others only (extra).
      const network = args.length > 1 ? (args[0] as { network?: unknown }).network : undefined;
      const attributes: Attributes = {
        "mcp.method.name": "tools/call",
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": name,
        "flare.network": typeof network === "string" && NETWORKS.has(network) ? network : "default",
      };
      const start = performance.now();
      return tracer.startActiveSpan(`tools/call ${name}`, { kind: SpanKind.SERVER, attributes }, async (span) => {
        try {
          const result = (await cb(...args)) as { isError?: boolean } | undefined;
          if (result?.isError) attributes["error.type"] = "tool_error";
          return result;
        } catch (error) {
          attributes["error.type"] = error instanceof Error ? error.name : "_OTHER";
          span.recordException(error as Error);
          throw error;
        } finally {
          if (attributes["error.type"]) {
            span.setAttribute("error.type", attributes["error.type"]).setStatus({ code: SpanStatusCode.ERROR });
          }
          span.end();
          operationDuration.record((performance.now() - start) / 1000, attributes);
        }
      });
    }) as never)) as McpServer["registerTool"];
}
