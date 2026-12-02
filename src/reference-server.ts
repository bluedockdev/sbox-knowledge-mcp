import { readFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { search } from "./index/search.js";
import { httpPolicy } from "./http-policy.js";
import { root } from "./knowledge/engine.js";
import { catalog, installedStatus, lookupBuild, prepareInstalled, startInstalled } from "./knowledge/installed.js";
import { diffApiResult, lookupApiResult, sourceLookup } from "./knowledge/queries.js";
import { formatDiffReport } from "./knowledge/reports.js";

const staticFiles = new Map([
  ["/", ["index.html", "text/html"]],
  ["/reference.js", ["reference.js", "text/javascript"]],
  ["/reference.css", ["reference.css", "text/css"]],
]);
const security = httpPolicy({});

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }).end(JSON.stringify(body));
}

function required(params: URLSearchParams, name: string): string {
  const value = params.get(name)?.trim();
  if (!value || value.length > 600) throw new Error(`Supply a valid ${name}`);
  return value;
}

async function api(path: string, params: URLSearchParams, res: ServerResponse): Promise<void> {
  const build = params.get("build") || undefined;
  const member = params.get("member") || undefined;
  const assembly = params.get("assembly") || undefined;
  switch (path) {
    case "/api/builds": {
      await prepareInstalled();
      const status = installedStatus();
      const entries = (await catalog()).map(({ build: { id, version, branch, steamBuildId, indexedAt } }) => ({ id, version, branch, steamBuildId, indexedAt }));
      send(res, 200, { builds: [...new Map(entries.map(entry => [entry.id, entry])).values()], current: status.indexedBuild?.id,
        state: status.state, lastError: status.lastError });
      return;
    }
    case "/api/search": {
      const query = required(params, "q");
      if (!build) await prepareInstalled();
      const snapshot = await lookupBuild(build);
      const kind = params.get("kind") ?? "type";
      if (!["type", "method", "property", "field", "constructor", "all"].includes(kind)) throw new Error("Unknown search kind");
      send(res, 200, await search(query, { kind, semantic: false, limit: 20 }, snapshot));
      return;
    }
    case "/api/type": {
      const offset = Number(params.get("offset") ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid member offset");
      send(res, 200, await lookupApiResult({ fullName: required(params, "name"), build, member, assembly, offset, limit: 40, publicOnly: true }));
      return;
    }
    case "/api/source":
      send(res, 200, { text: await sourceLookup({ fullName: required(params, "name"), member, assembly, build, limit: 120 }) });
      return;
    case "/api/diff": {
      const fullName = required(params, "name");
      const diff = await diffApiResult({ from: required(params, "from"), to: required(params, "to"), fullName, limit: 60 });
      if (params.get("format") === "markdown") {
        res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-store",
          "Content-Disposition": 'attachment; filename="sbox-api-diff.md"' }).end(`${formatDiffReport(fullName, diff)}\n`);
      } else send(res, 200, diff);
      return;
    }
    default: send(res, 404, { error: "Unknown API route" });
  }
}

async function main() {
  const port = Number(process.env.SBOX_KNOWLEDGE_REFERENCE_PORT ?? 3100);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid SBOX_KNOWLEDGE_REFERENCE_PORT");
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (security.validate(req.headers)) { send(res, 403, { error: "Untrusted Host or Origin" }); return; }
    if (req.method !== "GET") { send(res, 405, { error: "The reference accepts read-only GET requests" }); return; }
    try {
      const { pathname, searchParams } = new URL(req.url ?? "/", "http://127.0.0.1");
      const asset = staticFiles.get(pathname);
      if (asset) {
        const [filename, contentType] = asset;
        res.writeHead(200, { "Content-Type": `${contentType}; charset=utf-8`, "Cache-Control": "no-store" })
          .end(await readFile(join(root, "reference", filename)));
      } else await api(pathname, searchParams, res);
    } catch (error) {
      if (res.headersSent) res.destroy();
      else send(res, 400, { error: (error as Error).message });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const listener = server.address();
  const bound = typeof listener === "object" && listener ? listener.port : port;
  console.log(`s&box API reference listening at http://127.0.0.1:${bound}/`);
  startInstalled(() => {});
}

main().catch(error => {
  console.error(`Reference server failed: ${(error as Error).message}`);
  process.exitCode = 1;
});
