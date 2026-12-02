import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { createMcpServer, printTools, SERVER_NAME, SERVER_VERSION } from "./server-factory.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");

async function main() {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);

  const divider = "─".repeat(52);
  console.error("");
  console.error(`  ${divider}`);
  console.error(`  ${SERVER_NAME}  v${SERVER_VERSION} (stdio)`);
  console.error(`  ${divider}`);
  console.error("");
  console.error("  Tools:");
  console.error(printTools());
  console.error("");

  console.error("  Codex (run):");
  console.error(`    codex mcp add sbox-knowledge -- node ${resolve(ROOT_DIR, "dist", "server-stdio.js")}`);
  console.error("");
  console.error("  Codex (~/.codex/config.toml):");
  console.error("    [mcp_servers.sbox-knowledge]");
  console.error(`    command = "node"`);
  console.error(`    args = ["${resolve(ROOT_DIR, "dist", "server-stdio.js").replace(/\\/g, "\\\\")}"]`);
  console.error("");
  console.error(`  ${divider}`);
  console.error("");
}

main().catch((err) => {
  console.error("Failed to start stdio server:", err);
  process.exit(1);
});
