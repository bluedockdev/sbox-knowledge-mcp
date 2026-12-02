import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { httpPolicy } from "./http-policy.js";
import { createMcpServer, SERVER_NAME, SERVER_VERSION } from "./server-factory.js";

interface Session {
  server: ReturnType<typeof createMcpServer>;
  transport: StreamableHTTPServerTransport;
  lastUsed: number;
}

const sessions = new Map<string, Session>();
const maxSessions = 128;
const idleLimit = 30 * 60_000;
let initializing = 0;

function reject(res: ServerResponse, code: number, message: string): void {
  res.writeHead(code, { "Content-Type": "text/plain; charset=utf-8" }).end(message);
}

async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const id = req.headers["mcp-session-id"];
  if (id !== undefined) {
    const session = typeof id === "string" ? sessions.get(id) : undefined;
    if (!session) { reject(res, 404, "Unknown MCP session"); return; }
    session.lastUsed = Date.now();
    await session.transport.handleRequest(req, res);
    return;
  }
  if (req.method !== "POST") { reject(res, 400, "Initialize an MCP session first"); return; }
  if (sessions.size + initializing >= maxSessions) { reject(res, 503, "MCP session capacity reached"); return; }

  initializing++;
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: randomUUID,
    onsessioninitialized: sessionId => { sessions.set(sessionId, session); },
    onsessionclosed: sessionId => { sessions.delete(sessionId); },
  });
  const session = { server, transport, lastUsed: Date.now() };
  try {
    await server.connect(transport);
    const priorClose = transport.onclose;
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
      priorClose?.();
    };
    await transport.handleRequest(req, res);
  } finally {
    initializing--;
    if (!transport.sessionId) await server.close();
  }
}

async function main(): Promise<void> {
  const policy = httpPolicy(process.env);
  const port = Number(process.env.PORT || 3099);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid PORT");

  const httpServer = createServer(async (req, res) => {
    const preflight = req.method === "OPTIONS";
    const refusal = policy.validate(req.headers, preflight);
    if (refusal) {
      if (refusal === 401) res.setHeader("WWW-Authenticate", "Bearer");
      reject(res, refusal, refusal === 401 ? "Authentication required" : "Untrusted Host or Origin");
      return;
    }
    const path = (req.url ?? "").split("?", 1)[0];
    if (path !== "/mcp" && path !== "/") { reject(res, 404, "Unknown MCP endpoint"); return; }
    if (req.headers.origin) {
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID");
      res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
    }
    if (preflight) { res.writeHead(204).end(); return; }

    try { await handleMcp(req, res); }
    catch (error) {
      console.error(`HTTP MCP request failed: ${(error as Error).message}`);
      if (res.headersSent) res.destroy();
      else reject(res, 500, "MCP request failed");
    }
  });
  setInterval(() => {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (now - session.lastUsed <= idleLimit) continue;
      sessions.delete(id);
      void session.server.close().catch(error => console.error(`HTTP MCP session close failed: ${error.message}`));
    }
  }, 60_000).unref();

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, "127.0.0.1", resolve);
  });
  const address = httpServer.address();
  const boundPort = typeof address === "object" && address ? address.port : port;
  console.error(`${SERVER_NAME} v${SERVER_VERSION} listening at http://127.0.0.1:${boundPort}/mcp`);
}

main().catch(error => {
  console.error(`Failed to start HTTP server: ${error.message}`);
  process.exitCode = 1;
});
