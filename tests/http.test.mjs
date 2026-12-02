import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { httpPolicy } from "../dist-candidate/http-policy.js";

test("HTTP host and origin policy requires authentication for a public proxy hostname", () => {
  assert.throws(() => httpPolicy({ SBOX_KNOWLEDGE_HTTP_ALLOWED_HOSTS: "knowledge.example" }), /SBOX_KNOWLEDGE_HTTP_TOKEN/);
  const policy = httpPolicy({ SBOX_KNOWLEDGE_HTTP_ALLOWED_HOSTS: "knowledge.example", SBOX_KNOWLEDGE_HTTP_TOKEN: "test-token" });
  assert.equal(policy.validate({ host: "unlisted.example" }), 403);
  assert.equal(policy.validate({ host: "knowledge.example", origin: "http://knowledge.example" }), 403);
  assert.equal(policy.validate({ host: "knowledge.example" }), 401);
  assert.equal(policy.validate({ host: "knowledge.example", origin: "https://knowledge.example", authorization: "Bearer test-token" }), undefined);
});

test("optional HTTP transport enforces policy and completes a local MCP query", { timeout: 20_000 }, async t => {
  const child = spawn(process.execPath, [resolve("dist-candidate/server.js")], {
    env: { ...process.env, PORT: "0", SBOX_KNOWLEDGE_OFFLINE: "1", SBOX_ENGINE_PATH: resolve(".knowledge-cache/no-http-test-engine"),
      SBOX_KNOWLEDGE_HTTP_TOKEN: "test-token", SBOX_KNOWLEDGE_HTTP_ALLOWED_HOSTS: "", SBOX_KNOWLEDGE_HTTP_ALLOWED_ORIGINS: "https://client.example" },
    windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
  });
  const stopped = once(child, "exit");
  t.after(async () => { child.kill(); await stopped; });
  const endpoint = await new Promise((resolve, reject) => {
    let output = "";
    child.once("error", reject);
    child.once("exit", code => reject(new Error(`HTTP MCP exited with ${code}\n${output}`)));
    child.stderr.on("data", chunk => {
      output += chunk.toString();
      const match = output.match(/listening at (http:\/\/127\.0\.0\.1:\d+\/mcp)/);
      if (match) resolve(match[1]);
    });
  });
  const noToken = await fetch(endpoint);
  assert.equal(noToken.status, 401);
  await noToken.text();
  const deniedOrigin = await fetch(endpoint, { method: "OPTIONS", headers: { Origin: "https://unlisted.example" } });
  assert.equal(deniedOrigin.status, 403);
  await deniedOrigin.text();
  const allowedOrigin = await fetch(endpoint, { method: "OPTIONS", headers: { Origin: "https://client.example" } });
  assert.equal(allowedOrigin.status, 204);
  assert.equal(allowedOrigin.headers.get("Access-Control-Allow-Origin"), "https://client.example");

  const client = new Client({ name: "local-http-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), { requestInit: { headers: { Authorization: "Bearer test-token" } } });
  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion().name, "sbox-knowledge-mcp");
    const result = await client.callTool({ name: "knowledge_status", arguments: {} });
    assert.equal(result.isError, undefined);
    assert.equal(JSON.parse(result.content[0].text).online.offline, true);
    await transport.terminateSession();
  } finally {
    await client.close();
  }
});
