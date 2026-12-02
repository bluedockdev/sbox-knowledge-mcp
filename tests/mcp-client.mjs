import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export async function connect(entry, overrides = {}) {
  const env = Object.fromEntries(Object.entries({ ...process.env, ...overrides }).filter(([, value]) => value !== undefined));
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: "pipe" });
  const diagnostics = [];
  transport.stderr?.on("data", data => diagnostics.push(data.toString()));
  const client = new Client({ name: "knowledge-regression", version: "1.0.0" });
  await client.connect(transport);
  return {
    client, diagnostics,
    async query(name, args = {}, timeout) {
      const result = await client.callTool({ name, arguments: args }, undefined, timeout ? { timeout } : undefined);
      const text = result.content[0]?.text;
      if (result.isError) throw new Error(text);
      return text;
    },
    close: () => client.close(),
  };
}
