import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  createStdioClient,
  extractToolText,
  loadGoldenCases,
  ROOT_DIR,
  runGoldenCase,
} from "./helpers/mcp-client.js";

const liveIndexDir = process.env.SBOX_INDEX_DIR
  ? resolve(process.env.SBOX_INDEX_DIR)
  : resolve(ROOT_DIR, "index");

const hasLiveIndex =
  existsSync(resolve(liveIndexDir, "index.json")) &&
  existsSync(resolve(liveIndexDir, "types.json")) &&
  existsSync(resolve(liveIndexDir, "docs.json"));

const requireLiveIndex = process.env.SBOX_REQUIRE_LIVE_INDEX === "1";

describe("live-index: real API & docs index via STDIO", () => {
  if (!hasLiveIndex && !requireLiveIndex) {
    it("skips live-index tests when index/ is not built", (t) => {
      t.skip(
        `Live index not found at ${liveIndexDir}. Run 'npm run setup' or set SBOX_INDEX_DIR.`
      );
    });
    return;
  }

  let client: Client;
  let closeClient: () => Promise<void>;

  before(async () => {
    assert.ok(
      hasLiveIndex,
      `SBOX_REQUIRE_LIVE_INDEX=1 is set, but live index files (index.json, types.json, docs.json) were not found at ${liveIndexDir}. Run 'npm run setup' or set SBOX_INDEX_DIR.`
    );

    const conn = await createStdioClient({
      indexDir: liveIndexDir,
      disableSemantic: process.env.SBOX_TEST_SEMANTIC !== "1",
    });
    client = conn.client;
    closeClient = conn.close;
  });

  after(async () => {
    if (closeClient) await closeClient();
  });

  it("contains populated API and docs indexes", () => {
    const apiIdx = JSON.parse(
      readFileSync(resolve(liveIndexDir, "index.json"), "utf-8")
    ) as { typeCount: number; memberCount: number };
    const docsIdx = JSON.parse(
      readFileSync(resolve(liveIndexDir, "docs.json"), "utf-8")
    ) as { docCount: number; sectionCount: number };

    assert.ok(
      apiIdx.typeCount >= 100,
      `Expected >= 100 API types, got ${apiIdx.typeCount}`
    );
    assert.ok(
      apiIdx.memberCount >= 500,
      `Expected >= 500 API members, got ${apiIdx.memberCount}`
    );
    assert.ok(
      docsIdx.docCount >= 10,
      `Expected >= 10 docs, got ${docsIdx.docCount}`
    );
  });

  for (const testCase of loadGoldenCases()) {
    it(`live golden query [${testCase.id}]: ${testCase.prompt}`, async () => {
      await runGoldenCase(client, testCase);
    });
  }

  if (process.env.SBOX_TEST_SEMANTIC === "1") {
    it("performs semantic re-ranked search_api when SBOX_TEST_SEMANTIC=1", async () => {
      const res = extractToolText(
        await client.callTool({
          name: "search_api",
          arguments: {
            query: "how do I spawn a networked object",
            kind: "all",
            semantic: true,
          },
        })
      );
      assert.equal(res.isError, false);
      assert.ok(res.text.includes("Sandbox."));
    });
  }
});
