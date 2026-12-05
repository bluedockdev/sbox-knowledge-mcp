import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { SERVER_NAME, SERVER_VERSION } from "../src/server-factory.js";
import { tools } from "../src/tools/tools.js";
import {
  extractToolText,
  FIXTURE_INDEX_DIR,
  loadGoldenCases,
  runGoldenCase,
  startHttpServerAndConnect,
  type HttpServerHandle,
} from "./helpers/mcp-client.js";

describe("protocol: Streamable HTTP transport (dist/server.js)", () => {
  let server: HttpServerHandle;

  before(async () => {
    server = await startHttpServerAndConnect({
      indexDir: FIXTURE_INDEX_DIR,
      disableSemantic: true,
    });
  });

  after(async () => {
    await server.stop();
  });

  it("responds to CORS preflight OPTIONS /mcp with 204", async () => {
    const res = await fetch(server.mcpUrl, { method: "OPTIONS" });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
  });

  it("serves MCP tools and golden queries over Streamable HTTP", async () => {
    const session = await server.connectClient();
    try {
      const info = session.client.getServerVersion();
      assert.equal(info?.name, SERVER_NAME);
      assert.equal(info?.version, SERVER_VERSION);

      const listed = await session.client.listTools();
      assert.deepEqual(
        listed.tools.map((t) => t.name).sort(),
        Object.keys(tools).sort()
      );

      for (const testCase of loadGoldenCases("both")) {
        await runGoldenCase(session.client, testCase);
      }
    } finally {
      await session.close();
    }
  });

  it("supports multiple independent client sessions concurrently", async () => {
    const sessionA = await server.connectClient();
    const sessionB = await server.connectClient();
    try {
      const [resA, resB] = await Promise.all([
        sessionA.client.callTool({
          name: "get_type",
          arguments: { fullName: "Sandbox.DamageInfo" },
        }),
        sessionB.client.callTool({
          name: "search_docs",
          arguments: { query: "tracing", category: "physics", limit: 3 },
        }),
      ]);

      const outA = extractToolText(resA);
      const outB = extractToolText(resB);

      assert.equal(outA.isError, false);
      assert.ok(outA.text.includes("# Sandbox.DamageInfo"));
      assert.equal(outB.isError, false);
      assert.ok(outB.text.includes("sbox-docs/physics/tracing.md"));
    } finally {
      await Promise.allSettled([sessionA.close(), sessionB.close()]);
    }
  });
});
