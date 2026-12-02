import { resolve } from "node:path";
import { connect } from "./mcp-client.mjs";

const [directory = "dist", mode = "installed"] = process.argv.slice(2);
const mcp = await connect(resolve(directory, "server-stdio.js"));
try {
  const { tools } = await mcp.client.listTools();
  console.log(JSON.stringify({ server: mcp.client.getServerVersion(), tools: tools.map(tool => tool.name) }));
  if (mode === "upstream") {
    console.log((await mcp.query("search_api", { query: "Rigidbody", kind: "type", semantic: false })).split("\n").slice(0, 5).join("\n"));
  } else if (mode === "online") {
    console.log(await mcp.query("refresh_knowledge", { scope: "online", wait: true }, 8 * 60_000));
    console.log((await mcp.query("search_docs", { query: "whitelist", source: "sbox-docs", limit: 1 })).slice(0, 500));
    console.log(await mcp.query("get_managed_source", { path: "PhysicsWorld.cs", limit: 4 }));
  } else {
    for (const fullName of ["Sandbox.Rigidbody", "Sandbox.PhysicsWorld", "Sandbox.Mounting.BaseGameMount", "Editor.EditorScene"]) {
      const result = await mcp.query("api_availability", { fullName });
      const firstBreak = result.indexOf("\n");
      const parsed = JSON.parse(result.slice(firstBreak + 1));
      console.log(JSON.stringify({ fullName, build: result.slice(0, firstBreak), assembly: parsed.assembly, availability: parsed.availability }));
    }
    const selection = await mcp.query("api_availability", { fullName: "Editor.SceneEditorSession", member: "P:Editor.SceneEditorSession.Selection" });
    console.log(selection);
    const result = await mcp.query("lookup_api", { fullName: "Sandbox.ModelRenderer", member: "M:Sandbox.ModelRenderer.GetAttachmentObject(System.String)" });
    console.log(result.slice(0, 4500));
    console.log(await mcp.query("knowledge_status", { includeBuilds: true }));
  }
} finally {
  await mcp.close();
}
