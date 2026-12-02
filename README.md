# sbox-knowledge-mcp

This MCP server answers s&box API questions over **STDIO**. It indexes the selected local engine's managed metadata and XML documentation, then synchronizes Facepunch's schema, documentation, managed source, and configured examples independently. Installed signatures take precedence when an online source differs. Start with `knowledge_status`, then use `lookup_api` for exact signatures and `api_availability` for sandbox evidence.

See the [maintenance guide](docs/maintenance.md) for engine selection, offline use, verification, and rollback of a shared installation.

---

## Platform Support

| Platform | Status | Notes |
|----------|--------|-------|
| **Windows** | **Fully functional** | One-command auto-install & setup (`setup.bat` / `setup.ps1`) installs missing tools, builds indexes, and compiles the server automatically. |
| **Linux** | **In the works** | A dedicated one-command Linux setup script is coming soon. In the meantime, [Manual Setup](#manual-setup-linux--advanced) works if you already have Node.js, Git, and the .NET 10 SDK installed. |

---

## Step 1: One-Command Setup (Windows)

Clone or download this repository, open a terminal in the repo folder, and run **one command** (or just double-click `setup.bat`):

```powershell
.\setup.bat
```

Or run the PowerShell script directly:

```powershell
powershell -ExecutionPolicy Bypass -File .\setup.ps1
```

### What the setup script does for you
1. **Installs missing prerequisites automatically via `winget`:**
   - Node.js (LTS)
   - Git
   - .NET 10 SDK (used by the API schema pipeline)
2. **Installs Node packages & Playwright Chromium** (used to scrape `sbox.game` links/source pages).
3. **Checks for API updates & builds the indexes:**
   - Checks `sbox.game/api/schema` for a new `api.json`. If a new version is found (or no local index exists yet), downloads and indexes it; if your local index is already up to date, it skips rebuilding.
   - Clones example repos and `sbox-docs`, then builds the documentation search index. GitHub `/tree/<branch>/<subpath>` URLs (such as `sbox-public/tree/master/game/addons/sandbox`) use sparse-checkout to download only the target folder, and private or deleted repos are automatically skipped and removed without prompting for GitHub sign-in.
4. **Compiles the STDIO server** (`dist/server-stdio.js`) and **prints a ready-to-paste MCP config** with your exact file path.

The runtime also refreshes the shared cache in the background. Use a current Node.js LTS (22.13 or later) and the .NET 10 SDK to build the metadata tools. The legacy setup commands remain available for the upstream online indexes and platform scraper.

<details>
<summary>Optional setup flags</summary>

Pass any of these flags to `.\setup.bat` or `.\setup.ps1`:

- `-SkipIndex` — skip checking/rebuilding the API index
- `-SkipRepos` — skip cloning/scraping example repos
- `-SkipDocs` — skip cloning/rebuilding doc sources
- `-SkipPlaywright` — skip installing Playwright Chromium
- `-Http` — start the alternative HTTP server on port `3099` instead of exiting after building STDIO

</details>

---

## Step 2: Connect to Your Agent / Harness (STDIO)

By default, `sbox-knowledge-mcp` uses **STDIO** transport. That means:
- **No background server to manage** — your AI client starts the server automatically when an agent session begins and shuts it down when the session ends.
- **Activates only where you need it** — add the config to your **s&box project's workspace config** (recommended) instead of your global config, so the server never starts when you are working on non-s&box projects.

Replace `<path-to-repo>` below with the folder where you cloned this repo (for example, `C:/git/sbox-knowledge-mcp/dist/server-stdio.js` — `setup.bat` prints the exact path for you at the end).

### Antigravity / Cursor / Claude Desktop / opencode

Add this to your client's MCP configuration file:
- **Cursor (project-scoped, recommended):** `.cursor/mcp.json` in your s&box project
- **opencode (project-scoped, recommended):** `.opencode/config.json` in your s&box project
- **Antigravity:** your MCP config (`mcp_config.json` via MCP Servers UI)
- **Claude Desktop:** `claude_desktop_config.json`

```json
{
  "mcpServers": {
    "sbox-knowledge": {
      "command": "node",
      "args": ["<path-to-repo>/dist/server-stdio.js"]
    }
  }
}
```

### Claude Code

```bash
claude mcp add sbox-knowledge -- node "<path-to-repo>/dist/server-stdio.js"
```

### OpenAI Codex

Codex supports STDIO out of the box and reads the server's `instructions` field (configured in `src/server-factory.ts`).

**Option A — CLI:**

```bash
codex mcp add sbox-knowledge -- node <path-to-repo>/dist/server-stdio.js
```

**Option B — `~/.codex/config.toml`:**

```toml
[mcp_servers.sbox-knowledge]
command = "node"
args = ["<path-to-repo>/dist/server-stdio.js"]
```

### Alternative: Streamable HTTP Mode

If you prefer running a single shared server on port `3099` instead of letting each client spawn STDIO on demand:

```bash
npm run start:http
# or run full setup + start HTTP server:
.\setup.bat -Http
```

Then point your client at `http://127.0.0.1:3099/mcp`. The HTTP listener accepts loopback connections. A deployment behind a TLS reverse proxy must configure `SBOX_KNOWLEDGE_HTTP_ALLOWED_HOSTS` and `SBOX_KNOWLEDGE_HTTP_TOKEN`, preserve the original Host header, and send the token as an `Authorization: Bearer` header. Use `SBOX_KNOWLEDGE_HTTP_ALLOWED_ORIGINS` for any cross-origin browser clients. These settings leave STDIO available as the default transport.

```json
{
  "mcpServers": {
    "sbox-knowledge": {
      "url": "http://127.0.0.1:3099/mcp"
    }
  }
}
```

---

## Updating the Knowledge Base

Whenever Facepunch releases a new s&box update, just re-run `.\setup.bat` (or `npm run setup`):
- **API schema:** Automatically checks `sbox.game/api/schema` against `index/.api-meta.json`. If nothing changed, it skips the download and rebuild; if a new version is available, it downloads and re-indexes it. Pass `--force` (`npm run setup -- --force` or `npm run pipeline -- --force`) to force a rebuild.
- **Docs:** Run `npm run build-docs` after pulling or editing doc sources.

---

## Available Tools

| Tool | Description |
|------|-------------|
| `search_api` | Two-pass search (lunr keyword → optional semantic re-rank) across API types, methods, and properties |
| `get_type` | Complete type info: base type, members, attributes, and docs |
| `find_usages` | Everywhere a type is referenced in the API |
| `find_by_attribute` | Members with a specific attribute (e.g. `[Rpc]`, `[ConVar]`) |
| `search_docs` | Full-text search over `sbox-docs` markdown, filterable by `source`/`category` |
| `get_doc` | Full content of a docs page by path |
| `get_examples` | Curated examples, or `topic: "repos"` to list example repos |
| `get_sbox_source` | Scrape source from a `sbox.game` platform repo (Playwright) |

---

## How Search & Re-Ranking Works

When an agent searches the s&box API (`search_api`), it finds the best matches in two quick steps — **no external API keys required**:

1. **Keyword match first:** Quickly finds API classes, methods, and properties that match the words (or partial words) in your query.
2. **Smart re-ranking by meaning:** A small local AI model (~80 MB, downloaded once automatically on first search) looks at the top 50 matches and moves the ones that best match *what you actually meant* to the top. That way, plain-English questions like *"how do I spawn an entity"* still find the right APIs even if you don't know the exact class name. If you're offline or the model isn't available, it simply skips step 2 and returns the keyword results.

Searching documentation (`search_docs`) uses fast keyword search across all indexed doc pages.

---

## Example in Action

**Prompt:**
> *"In the s&box engine, how would I create a new networked game object via code?"*

<details open>
<summary><strong>How the agent uses <code>sbox-knowledge</code> to answer (thinking &amp; tool calls)</strong></summary>

1. **Search the docs for the concept:**
   Calls `search_docs({ query: "NetworkSpawn create networked game object", limit: 5 })`
   → Finds `sbox-docs/networking/networked-objects.md` (*Instantiating a Networked Object*, *Refreshing a Networked Object*, *Network Mode*, *Interpolation*).
2. **Verify the exact API symbol:**
   Calls `search_api({ query: "NetworkSpawn", kind: "method" })`
   → Confirms `Sandbox.GameObject.NetworkSpawn` exists on `GameObject`.
3. **Read the full documentation page for edge cases &amp; gotchas:**
   Calls `get_doc({ path: "sbox-docs/networking/networked-objects.md" })`
   → Learns that components/children must be added *before* `NetworkSpawn()` (or synced later via `Network.Refresh()`), and that `NetworkSpawn(connection)` sets ownership.

</details>

**Agent Output:**

In s&box, create a `GameObject` (or clone a prefab), attach its components/children first, and then call `NetworkSpawn()`:

```csharp
// 1. Create the GameObject (or clone a prefab)
var go = Scene.CreateObject();
go.Name = "MyNetworkedObject";
go.WorldPosition = new Vector3( 0, 0, 64 );

// 2. Add any components / children BEFORE calling NetworkSpawn()
go.Components.Create<ModelRenderer>();
go.Components.Create<MyNetworkedComponent>();

// 3. Network-spawn it (sends it to all connected clients)
//    Optionally pass a Connection to assign an owner: go.NetworkSpawn( connection );
go.NetworkSpawn();
```

- **Add components & children first:** Only components/hierarchy present when `NetworkSpawn()` runs are sent to clients.
- **Later changes:** Call `go.Network.Refresh()` if you add/enable/disable components or change children afterwards.

---

## Custom Doc Sources

`sbox-docs` and any extra doc repos are listed in `docs/sources.txt`:

```
# name|clone-url|subdir
sbox-docs|https://github.com/Facepunch/sbox-docs|docs
shaders|https://github.com/wheatleymf/shaders|categories
```

Both markdown (`.md`) and HTML (`.html`) docs are supported. Rebuild the docs index after editing:

```bash
npm run build-docs
```

---

## Manual Setup (Linux / Advanced)

> Dedicated one-command Linux auto-install is **in the works**. Until then, make sure **Node.js (LTS)**, **Git**, and the **.NET 10 SDK** are installed first.

```bash
# 1. Install dependencies and headless browser
npm install
npx playwright install chromium

# 2. Build API index, clone repos/docs, build docs index, and compile STDIO server
npm run setup

# Or skip setup steps you have already completed and just compile
npm run setup -- --skip-index --skip-repos --skip-docs
```

Useful npm scripts:
- `npm start` / `npm run start:stdio` — run the STDIO server (`dist/server-stdio.js`)
- `npm run start:http` — run the Streamable HTTP server (`dist/server.js`)
- `npm run build` — compile TypeScript to `dist/`
- `npm run pipeline` — check for a new `api.json` and rebuild the API index if updated
- `npm run build-docs` — rebuild `index/docs.json`

---

## Project Structure

```
setup.bat / setup.ps1    Windows one-command auto-install & setup
scripts/
  run-with-fallback.mjs  Auto-launches setup.ps1 on Windows if build/setup fails
src/
  server-stdio.ts        STDIO transport (default)
  server.ts              HTTP server (Streamable HTTP transport)
  server-factory.ts      Shared McpServer setup + agent instructions
  start.ts               Setup orchestrator (API index, repos, docs, build)
  run-pipeline.ts        Checks sbox.game for API updates and runs .NET indexer
  tools/tools.ts         MCP tool implementations
  index/                 Schema, loaders, and lunr + semantic search
pipeline/
  SboxKnowledgePipeline/ .NET 10 index builder (Facepunch.AssemblySchema)
docs/
  sources.txt            Doc repo config
examples/                Curated example files
index/                   Generated index files (gitignored)
```

---

## Credits & License

- Built on s&box engine resources by **Facepunch** (`sbox-docs`, `sbox-public`, and `Facepunch.AssemblySchema`) and shader documentation by **wheatleymf** (`wheatleymf/shaders`).
- Licensed under the **ISC** license.
