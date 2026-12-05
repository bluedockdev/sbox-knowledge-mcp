import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import net from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../../src/server-factory.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = resolve(__dirname, "../..");
export const FIXTURE_INDEX_DIR = resolve(ROOT_DIR, "tests/fixtures/index");
export const GOLDEN_QUERIES_PATH = resolve(ROOT_DIR, "tests/cases/golden-queries.json");

export interface GoldenExpectation {
  isError?: boolean;
  contains?: string[];
  containsInsensitive?: string[];
  containsAny?: string[];
  notContains?: string[];
  regex?: string[];
  minLength?: number;
}

export interface GoldenStep {
  tool: string;
  args: Record<string, unknown>;
  expect: GoldenExpectation;
}

export interface GoldenQueryCase {
  id: string;
  prompt: string;
  tags: string[];
  scope: "both" | "live-only";
  steps: GoldenStep[];
}

export interface ToolCallOutput {
  text: string;
  isError: boolean;
  raw: unknown;
}

export function loadGoldenCases(scope?: "both" | "live-only"): GoldenQueryCase[] {
  const raw = readFileSync(GOLDEN_QUERIES_PATH, "utf-8");
  const all = JSON.parse(raw) as GoldenQueryCase[];
  if (!scope) return all;
  return all.filter((c) => c.scope === scope);
}

export function extractToolText(result: unknown): ToolCallOutput {
  const res = result as {
    content?: Array<{ type?: string; text?: string }>;
    isError?: boolean;
  };
  const parts = (res.content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text as string);
  return {
    text: parts.join("\n"),
    isError: Boolean(res.isError),
    raw: result,
  };
}

export function assertStepExpectation(
  caseId: string,
  prompt: string,
  step: GoldenStep,
  output: ToolCallOutput
): void {
  const preview =
    output.text.length > 600
      ? output.text.slice(0, 600) + "\n... [truncated]"
      : output.text;
  const ctx = `[case=${caseId} tool=${step.tool} args=${JSON.stringify(step.args)}]\nPrompt: ${prompt}\nOutput:\n${preview}`;

  const expectedError = step.expect.isError ?? false;
  assert.equal(
    output.isError,
    expectedError,
    `Expected isError=${expectedError}, got ${output.isError}\n${ctx}`
  );

  if (step.expect.minLength !== undefined) {
    assert.ok(
      output.text.length >= step.expect.minLength,
      `Expected output length >= ${step.expect.minLength}, got ${output.text.length}\n${ctx}`
    );
  }

  for (const needle of step.expect.contains ?? []) {
    assert.ok(
      output.text.includes(needle),
      `Expected output to contain ${JSON.stringify(needle)}\n${ctx}`
    );
  }

  for (const needle of step.expect.containsInsensitive ?? []) {
    assert.ok(
      output.text.toLowerCase().includes(needle.toLowerCase()),
      `Expected output (case-insensitive) to contain ${JSON.stringify(needle)}\n${ctx}`
    );
  }

  if (step.expect.containsAny && step.expect.containsAny.length > 0) {
    const matched = step.expect.containsAny.some((n) => output.text.includes(n));
    assert.ok(
      matched,
      `Expected output to contain any of ${JSON.stringify(step.expect.containsAny)}\n${ctx}`
    );
  }

  for (const forbidden of step.expect.notContains ?? []) {
    assert.ok(
      !output.text.includes(forbidden),
      `Expected output NOT to contain ${JSON.stringify(forbidden)}\n${ctx}`
    );
  }

  for (const pattern of step.expect.regex ?? []) {
    const re = new RegExp(pattern, "m");
    assert.ok(
      re.test(output.text),
      `Expected output to match /${pattern}/m\n${ctx}`
    );
  }
}

export async function runGoldenCase(
  client: Client,
  testCase: GoldenQueryCase
): Promise<void> {
  for (const step of testCase.steps) {
    const raw = await client.callTool({
      name: step.tool,
      arguments: step.args,
    });
    const output = extractToolText(raw);
    assertStepExpectation(testCase.id, testCase.prompt, step, output);
  }
}

export async function createInMemoryClient(): Promise<{
  client: Client;
  server: ReturnType<typeof createMcpServer>;
  close: () => Promise<void>;
}> {
  const server = createMcpServer();
  const client = new Client(
    { name: "test-inmemory-client", version: "1.0.0" },
    { capabilities: {} }
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return {
    client,
    server,
    close: async () => {
      await Promise.allSettled([client.close(), server.close()]);
    },
  };
}

export interface SubprocessClientOptions {
  indexDir?: string;
  disableSemantic?: boolean;
}

export async function createStdioClient(
  options: SubprocessClientOptions = {}
): Promise<{
  client: Client;
  transport: StdioClientTransport;
  getStderr: () => string;
  close: () => Promise<void>;
}> {
  const env: Record<string, string> = {
    ...getDefaultEnvironment(),
  };
  if (options.indexDir) {
    env.SBOX_INDEX_DIR = resolve(options.indexDir);
  }
  if (options.disableSemantic) {
    env.SBOX_DISABLE_SEMANTIC = "1";
  }

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(ROOT_DIR, "dist/server-stdio.js")],
    cwd: ROOT_DIR,
    env,
    stderr: "pipe",
  });

  let stderrBuf = "";
  transport.stderr?.on("data", (chunk: Buffer | string) => {
    stderrBuf += chunk.toString();
  });

  const client = new Client(
    { name: "test-stdio-client", version: "1.0.0" },
    { capabilities: {} }
  );

  await client.connect(transport);

  return {
    client,
    transport,
    getStderr: () => stderrBuf,
    close: async () => {
      await Promise.allSettled([client.close(), transport.close()]);
    },
  };
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate ephemeral port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolvePort(port);
      });
    });
  });
}

export interface HttpServerHandle {
  port: number;
  baseUrl: string;
  mcpUrl: URL;
  getStderr: () => string;
  connectClient: () => Promise<{
    client: Client;
    transport: StreamableHTTPClientTransport;
    close: () => Promise<void>;
  }>;
  stop: () => Promise<void>;
}

export async function startHttpServerAndConnect(
  options: SubprocessClientOptions = {}
): Promise<HttpServerHandle> {
  const port = await allocateFreePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
  };
  if (options.indexDir) {
    env.SBOX_INDEX_DIR = resolve(options.indexDir);
  }
  if (options.disableSemantic) {
    env.SBOX_DISABLE_SEMANTIC = "1";
  }

  const child: ChildProcess = spawn(
    process.execPath,
    [resolve(ROOT_DIR, "dist/server.js")],
    {
      cwd: ROOT_DIR,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  let stderrBuf = "";
  let stdoutBuf = "";

  await new Promise<void>((resolveReady, rejectReady) => {
    const timeout = setTimeout(() => {
      cleanup();
      child.kill();
      rejectReady(
        new Error(
          `HTTP server timed out starting on port ${port}.\nStderr:\n${stderrBuf}\nStdout:\n${stdoutBuf}`
        )
      );
    }, 15000);

    const onStderr = (chunk: Buffer) => {
      stderrBuf += chunk.toString();
      if (stderrBuf.includes(`Listening on port ${port}`)) {
        cleanup();
        resolveReady();
      }
    };

    const onStdout = (chunk: Buffer) => {
      stdoutBuf += chunk.toString();
    };

    const onExit = (code: number | null, signal: string | null) => {
      cleanup();
      rejectReady(
        new Error(
          `HTTP server exited prematurely (code=${code}, signal=${signal}).\nStderr:\n${stderrBuf}`
        )
      );
    };

    const cleanup = () => {
      clearTimeout(timeout);
      child.stderr?.off("data", onStderr);
      child.stdout?.off("data", onStdout);
      child.off("exit", onExit);
    };

    child.stderr?.on("data", onStderr);
    child.stdout?.on("data", onStdout);
    child.on("exit", onExit);
  });

  // Keep draining stderr/stdout after startup so pipes never backpressure
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrBuf += chunk.toString();
  });
  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutBuf += chunk.toString();
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const mcpUrl = new URL(`${baseUrl}/mcp`);

  const connectClient = async () => {
    const transport = new StreamableHTTPClientTransport(mcpUrl);
    const client = new Client(
      { name: "test-http-client", version: "1.0.0" },
      { capabilities: {} }
    );
    await client.connect(transport);
    return {
      client,
      transport,
      close: async () => {
        await Promise.allSettled([
          transport.terminateSession().catch(() => undefined),
          client.close(),
          transport.close(),
        ]);
      },
    };
  };

  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolveStop) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolveStop();
      }, 3000);

      child.once("exit", () => {
        clearTimeout(killTimer);
        resolveStop();
      });

      child.kill("SIGTERM");
    });
  };

  return {
    port,
    baseUrl,
    mcpUrl,
    getStderr: () => stderrBuf,
    connectClient,
    stop,
  };
}
