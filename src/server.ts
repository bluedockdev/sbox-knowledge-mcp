import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { existsSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { randomUUID } from "crypto";
import { networkInterfaces } from "os";
import { createServer, IncomingMessage, ServerResponse } from "http";
import { createMcpServer, printTools, SERVER_NAME, SERVER_VERSION } from "./server-factory.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");
const PORT = parseInt(process.env.PORT || "3099");
const INDEX_DIR = process.env.SBOX_INDEX_DIR
  ? resolve(process.env.SBOX_INDEX_DIR)
  : resolve(ROOT_DIR, "index");
const hasIndex = existsSync(resolve(INDEX_DIR, "index.json")) &&
  existsSync(resolve(INDEX_DIR, "types.json"));
const hasDocs = existsSync(resolve(INDEX_DIR, "docs.json"));

// Each client session gets its own McpServer + transport. This is required
// because a single McpServer only accepts one `initialize`; opencode and other
// clients open fresh connections (probes, reconnects) that must each initialize.
interface Session {
  id: string;
  server: ReturnType<typeof createMcpServer>;
  transport: StreamableHTTPServerTransport;
}
const sessions = new Map<string, Session>();

function getLocalIps(): string[] {
  const ips: string[] = [];
  const nets = networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] ?? []) {
      if (net.family === "IPv4" && !net.internal) {
        ips.push(net.address);
      }
    }
  }
  return ips;
}

async function handleRequest(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);

  // Route to the existing session if the client sent one.
  const sessionHeader =
    typeof req.headers["mcp-session-id"] === "string"
      ? (req.headers["mcp-session-id"] as string)
      : undefined;

  let session = sessionHeader ? sessions.get(sessionHeader) : undefined;

  // No session yet — this must be a fresh initialize (or an SSE stream open).
  // Create a new session with its own transport + server so each client can
  // run its own `initialize`.
  if (!session) {
    const id = randomUUID();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => id,
    });
    const server = createMcpServer();
    await server.connect(transport);
    session = { id, server, transport };
    sessions.set(id, session);
  }

  const prevOnClose = session.transport.onclose;
  session.transport.onclose = () => {
    sessions.delete(session!.id);
    prevOnClose?.();
  };

  try {
    await session.transport.handleRequest(req, res);
  } catch (err: any) {
    console.error(`Session ${session.id} request error: ${err.message}`);
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(err.message);
    } else {
      res.destroy();
    }
  }
}

async function main() {
  const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    console.error(`${method} ${url} [session: ${req.headers["mcp-session-id"] ?? "-"}]`);

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Mcp-Session-Id");

    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    await handleRequest(req, res);
  });

  await new Promise<void>((resolve) => httpServer.listen(PORT, "0.0.0.0", resolve));

  const divider = "─".repeat(52);
  const ips = getLocalIps();

  console.error("");
  console.error(`  ${divider}`);
  console.error(`  ${SERVER_NAME}  v${SERVER_VERSION}`);
  console.error(`  ${divider}`);
  console.error("");
  console.error(`  Listening on port ${PORT}`);
  console.error("");
  console.error("  Tools:");
  console.error(printTools());
  console.error("");

  const missing: string[] = [];
  if (!hasIndex) missing.push("API index (run 'npm run pipeline')");
  if (!hasDocs) missing.push("docs index (run 'npm run build-docs')");
  if (missing.length) {
    console.error(`  WARNING: Missing: ${missing.join(", ")}`);
    console.error("");
  }

  console.error("  Connect via:");
  console.error(`    http://localhost:${PORT}/mcp`);
  for (const ip of ips) {
    console.error(`    http://${ip}:${PORT}/mcp`);
  }
  console.error("");
  console.error("  opencode (.opencode/config.json):");
  console.error('    "mcpServers": {');
  console.error('      "sbox-knowledge": {');
  console.error(`        "url": "http://localhost:${PORT}/mcp"`);
  console.error("      }");
  console.error("    }");
  console.error("");
  console.error("  Codex (run):");
  console.error(`    codex mcp add sbox-knowledge -- http://localhost:${PORT}/mcp`);
  console.error("");
  console.error("  Codex (~/.codex/config.toml):");
  console.error("    [mcp_servers.sbox-knowledge]");
  console.error(`    url = "http://localhost:${PORT}/mcp"`);
  console.error("");
  console.error(`  ${divider}`);
  console.error("");
}

main().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
