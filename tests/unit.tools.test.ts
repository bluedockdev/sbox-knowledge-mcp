import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { resetDocsCache } from "../src/index/docs-search.js";
import { resetIndexCache } from "../src/index/loader.js";
import { resetSearchCache } from "../src/index/search.js";
import {
  SERVER_DESCRIPTION,
  SERVER_INSTRUCTIONS,
  SERVER_NAME,
  SERVER_VERSION,
} from "../src/server-factory.js";
import { tools } from "../src/tools/tools.js";
import {
  createInMemoryClient,
  extractToolText,
  FIXTURE_INDEX_DIR,
  loadGoldenCases,
  runGoldenCase,
} from "./helpers/mcp-client.js";

describe("unit: MCP tools and index search (fixture index)", () => {
  let prevIndexDir: string | undefined;
  let prevDisableSemantic: string | undefined;
  let client: Client;
  let closeClient: () => Promise<void>;

  before(async () => {
    prevIndexDir = process.env.SBOX_INDEX_DIR;
    prevDisableSemantic = process.env.SBOX_DISABLE_SEMANTIC;
    process.env.SBOX_INDEX_DIR = FIXTURE_INDEX_DIR;
    process.env.SBOX_DISABLE_SEMANTIC = "1";
    resetIndexCache();
    resetSearchCache();
    resetDocsCache();

    const conn = await createInMemoryClient();
    client = conn.client;
    closeClient = conn.close;
  });

  after(async () => {
    await closeClient();
    if (prevIndexDir === undefined) delete process.env.SBOX_INDEX_DIR;
    else process.env.SBOX_INDEX_DIR = prevIndexDir;
    if (prevDisableSemantic === undefined) delete process.env.SBOX_DISABLE_SEMANTIC;
    else process.env.SBOX_DISABLE_SEMANTIC = prevDisableSemantic;
    resetIndexCache();
    resetSearchCache();
    resetDocsCache();
  });

  it("exposes server metadata, instructions, and all 8 MCP tools", async () => {
    assert.equal(SERVER_NAME, "sbox-knowledge-mcp");
    assert.ok(SERVER_VERSION.length > 0);
    assert.ok(SERVER_DESCRIPTION.includes("s&box"));
    assert.ok(SERVER_INSTRUCTIONS.length > 100);
    const first512 = SERVER_INSTRUCTIONS.slice(0, 512);
    assert.ok(first512.includes("API reference"));
    assert.ok(first512.includes("sbox-docs"));
    assert.ok(first512.includes("Example repos"));

    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    const expected = Object.keys(tools).sort();
    assert.deepEqual(names, expected);

    for (const tool of listed.tools) {
      assert.ok(tool.description && tool.description.length > 10, `Missing description on ${tool.name}`);
      assert.ok(tool.inputSchema, `Missing inputSchema on ${tool.name}`);
    }
  });

  for (const testCase of loadGoldenCases("both")) {
    it(`golden query [${testCase.id}]: ${testCase.prompt}`, async () => {
      await runGoldenCase(client, testCase);
    });
  }

  it("filters search_api by kind='type' and kind='method'", async () => {
    const typeOnly = extractToolText(
      await client.callTool({
        name: "search_api",
        arguments: { query: "GameObject", kind: "type", semantic: false },
      })
    );
    assert.equal(typeOnly.isError, false);
    assert.ok(typeOnly.text.includes("## Types"));
    assert.ok(!typeOnly.text.includes("## Members"));
    assert.ok(typeOnly.text.includes("Sandbox.GameObject"));

    const methodOnly = extractToolText(
      await client.callTool({
        name: "search_api",
        arguments: { query: "NetworkSpawn", kind: "method", semantic: false },
      })
    );
    assert.equal(methodOnly.isError, false);
    assert.ok(!methodOnly.text.includes("## Types"));
    assert.ok(methodOnly.text.includes("## Members"));
    assert.ok(methodOnly.text.includes("Sandbox.GameObject.NetworkSpawn"));
  });

  it("respects search_docs limit, category, and source filters", async () => {
    const limited = extractToolText(
      await client.callTool({
        name: "search_docs",
        arguments: { query: "Sandbox", limit: 1 },
      })
    );
    assert.equal(limited.isError, false);
    const numberedLines = limited.text
      .split("\n")
      .filter((line) => /^\d+\.\s\*\*/.test(line));
    assert.ok(numberedLines.length <= 1, `Expected <= 1 doc hit, got ${numberedLines.length}`);

    const wrongCategory = extractToolText(
      await client.callTool({
        name: "search_docs",
        arguments: { query: "NetworkSpawn", category: "physics", limit: 5 },
      })
    );
    assert.equal(wrongCategory.isError, false);
    assert.ok(wrongCategory.text.includes("No docs found"));

    const shadersOnly = extractToolText(
      await client.callTool({
        name: "search_docs",
        arguments: { query: "HLSL", source: "shaders", limit: 5 },
      })
    );
    assert.equal(shadersOnly.isError, false);
    assert.ok(shadersOnly.text.includes("shaders/categories/functions.html"));
    assert.ok(!shadersOnly.text.includes("sbox-docs/"));
  });

  it("resolves get_doc across full path, id without .md, ./ prefix, and bare path", async () => {
    const variants = [
      "sbox-docs/networking/networked-objects.md",
      "sbox-docs/networking/networked-objects",
      "./sbox-docs/networking/networked-objects.md",
      "networking/networked-objects",
    ];
    for (const path of variants) {
      const res = extractToolText(
        await client.callTool({
          name: "get_doc",
          arguments: { path },
        })
      );
      assert.equal(res.isError, false, `Failed for path=${path}`);
      assert.ok(res.text.includes("# Networked Objects"), `Missing title for path=${path}`);
    }
  });

  it("matches find_by_attribute case-insensitively", async () => {
    const lower = extractToolText(
      await client.callTool({
        name: "find_by_attribute",
        arguments: { attribute: "rpc" },
      })
    );
    const upper = extractToolText(
      await client.callTool({
        name: "find_by_attribute",
        arguments: { attribute: "RPC" },
      })
    );
    assert.equal(lower.isError, false);
    assert.equal(upper.isError, false);
    assert.ok(lower.text.includes("Sandbox.GameObject.NetworkSpawn"));
    assert.ok(upper.text.includes("Sandbox.GameObject.NetworkSpawn"));
  });

  it("handles missing index directory cleanly without crashing", async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), "sbox-empty-idx-"));
    try {
      process.env.SBOX_INDEX_DIR = emptyDir;
      resetIndexCache();
      resetSearchCache();
      resetDocsCache();

      const apiRes = extractToolText(
        await client.callTool({
          name: "search_api",
          arguments: { query: "GameObject", semantic: false },
        })
      );
      assert.equal(apiRes.isError, true);
      assert.ok(apiRes.text.includes("Index not found"));

      const docsRes = extractToolText(
        await client.callTool({
          name: "search_docs",
          arguments: { query: "NetworkSpawn" },
        })
      );
      assert.equal(docsRes.isError, false);
      assert.ok(docsRes.text.includes("Docs index not available"));
    } finally {
      process.env.SBOX_INDEX_DIR = FIXTURE_INDEX_DIR;
      resetIndexCache();
      resetSearchCache();
      resetDocsCache();
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});
