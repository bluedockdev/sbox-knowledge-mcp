import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SERVER_NAME, SERVER_VERSION } from "../src/server-factory.js";
import { tools } from "../src/tools/tools.js";
import {
  createStdioClient,
  FIXTURE_INDEX_DIR,
  loadGoldenCases,
  runGoldenCase,
} from "./helpers/mcp-client.js";

describe("protocol: STDIO transport (dist/server-stdio.js)", () => {
  let client: Client;
  let getStderr: () => string;
  let closeClient: () => Promise<void>;

  before(async () => {
    const conn = await createStdioClient({
      indexDir: FIXTURE_INDEX_DIR,
      disableSemantic: true,
    });
    client = conn.client;
    getStderr = conn.getStderr;
    closeClient = conn.close;
  });

  after(async () => {
    await closeClient();
  });

  it("completes MCP initialize handshake and exposes server info & tools", async () => {
    const info = client.getServerVersion();
    assert.equal(info?.name, SERVER_NAME);
    assert.equal(info?.version, SERVER_VERSION);

    const instructions = client.getInstructions();
    assert.ok(instructions && instructions.includes("s&box knowledge server"));

    const listed = await client.listTools();
    assert.deepEqual(
      listed.tools.map((t) => t.name).sort(),
      Object.keys(tools).sort()
    );
  });

  for (const testCase of loadGoldenCases("both")) {
    it(`STDIO golden query [${testCase.id}]: ${testCase.prompt}`, async () => {
      await runGoldenCase(client, testCase);
    });
  }

  it("logs banner to stderr without corrupting STDIO JSON-RPC stream", async () => {
    // Allow brief flush of startup stderr lines from child process
    await new Promise((r) => setTimeout(r, 150));
    const stderr = getStderr();
    assert.ok(
      stderr.includes(`${SERVER_NAME}  v${SERVER_VERSION} (stdio)`),
      `Expected startup banner on stderr, got:\n${stderr}`
    );
  });
});
