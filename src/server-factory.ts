import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { tools, handleToolCall } from "./tools/tools.js";
import { installedProvenance, prepareInstalled, startInstalled } from "./knowledge/installed.js";
import { refreshOnline, startOnline } from "./knowledge/online.js";

export const SERVER_NAME = "sbox-knowledge-mcp";
export const SERVER_VERSION = "1.1.0";

export const SERVER_DESCRIPTION =
  "Serves s&box engine API knowledge to AI agents. Query types, methods, " +
  "properties, attributes, and usage examples from the s&box API schema.";

// Codex reads this `instructions` field during initialization and treats it as
// server-wide guidance alongside the tools. First 512 chars should be
// self-contained (they're the most likely to be used when deciding how to use the server).
export const SERVER_INSTRUCTIONS = `You are connected to the s&box knowledge server.

Start with knowledge_status when planning API-dependent work. Use lookup_api for installed signatures and exact overloads, api_availability for editor and gameplay evidence, and diff_api for retained builds. Use smoke_api when comparing installed versions. Treat stale and unmatched provenance explicitly. Public metadata alone does not establish sandbox permission.

WORKFLOW
1. For an exact API question (a class, method, or property), use search_api with kind=type to find types, then get_type for full details. Use find_usages to see how a type is referenced, and find_by_attribute to find members with a specific attribute like Rpc or ConVar.
2. For conceptual or how-to questions, use search_docs, then get_doc to read the full page.
3. For managed engine and configured example source use get_managed_source, which reads a pinned Git revision. get_sbox_source remains available for platform-only projects.`;

const legacyApi = new Set(["search_api", "get_type", "find_usages", "find_by_attribute"]);
let started = false;

export function createMcpServer(): McpServer {
  if (!started) {
    started = true;
    setImmediate(() => { startInstalled(() => { void refreshOnline(); }); startOnline(); });
  }
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
      description: SERVER_DESCRIPTION,
    },
    {
      instructions: SERVER_INSTRUCTIONS,
    }
  );

  for (const [name, def] of Object.entries(tools)) {
    (server as any).tool(name, def.description, def.inputSchema, async (args: any) => {
      try {
        const usesApi = legacyApi.has(name);
        if (usesApi) await prepareInstalled();
        const provenance = usesApi ? `${installedProvenance()}\n\n` : "";
        const result = await handleToolCall(name as any, args);
        return { content: [{ type: "text", text: provenance + result }] };
      } catch (err: any) {
        console.error(`Tool '${name}' error:`, err.message || err);
        return { content: [{ type: "text", text: `Error: ${err.message || err}` }], isError: true };
      }
    });
  }

  return server;
}

export function printTools(): string {
  const lines: string[] = [];
  for (const [name, def] of Object.entries(tools)) {
    const desc = def.description.split(". ")[0] + ".";
    lines.push(`    ${name.padEnd(22)} ${desc}`);
  }
  return lines.join("\n");
}
