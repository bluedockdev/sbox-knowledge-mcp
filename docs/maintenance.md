# Maintaining the build-aware s&box knowledge server

## Install and verify

Use one checkout with Node.js 22.13 or later, Git, and the .NET 10 SDK. `npm ci` restores dependencies and `npm run build` produces `dist/server-stdio.js` and both metadata tools. Register `node /absolute/path/to/sbox-knowledge-mcp/dist/server-stdio.js` as `sbox-knowledge` in each harness. Keep this separate from the engine's `sbox-cli` editor-control MCP.

For an existing installation, retain the upstream revision and a copy of the working `dist/` directory before upgrading. From the same checkout, run `npm test` to build and test `dist-candidate/`. Run `node tests/probe.mjs dist-candidate` against the selected real engine, then deploy the tested candidate to `dist/`. Verify `knowledge_status` and an exact query through each registered client. To roll back, stop the affected MCP sessions, restore the saved `dist/` directory, and reconnect.

After building, run `npm run reference` and open `http://127.0.0.1:3100/` for the local API browser. Select a retained build or compare two builds side by side. Links retain the build ID, type, and exact overload where selected. **Download diff report** saves the selected type's changes with the two full build IDs in Markdown. The reference only serves loopback requests and uses keyword search and cached source without loading the embedding model. Use `SBOX_KNOWLEDGE_REFERENCE_PORT` to choose a different loopback port. Stop it with Ctrl+C.

Run `npm run install:agent-skill` to link the checkout's `sbox-knowledge` skill into Codex, Claude Code, and Antigravity. To select an agent, use `npm run install:agent-skill -- claude` or substitute `codex` or `antigravity`. The links follow the maintained checkout, and the engine's `sbox-cli` bootstrap can update independently. Existing skill directories are preserved. [Antigravity skill locations](https://antigravity.google/docs/skills)

## Select an installation

Set `SBOX_ENGINE_PATH` to an installation root or configured alias. The next choice is `installation` in the optional, ignored `knowledge.local.json`; `SBOX_KNOWLEDGE_CONFIG` selects another config file. Without either explicit selection, the server checks `FACEPUNCH_ENGINE`, Steam's library and app manifests for app `590830`, then a sole configured installation. `knowledge_status` shows candidates and the selected Steam branch. Each client can select a different installation while sharing the same cache.

```json
{
  "installation": "staging",
  "installations": {
    "release": "D:/SteamRelease/steamapps/common/sbox",
    "staging": "C:/Program Files (x86)/Steam/steamapps/common/sbox",
    "sbox-public": "D:/Engine/sbox-public/game"
  },
  "steamLibraries": ["D:/SteamLibrary"]
}
```

Engine builds use `.version`, Steam's build ID and branch where available, and SHA-256 fingerprints for managed engine assemblies and adjacent XML. The extractor reads the PE and ECMA-335 metadata without loading engine assemblies as code. It takes `Sandbox.*.dll` and `Facepunch.ActionGraphs.dll` from `bin/managed`; `assemblyNames` adds explicitly named DLLs. Tool status attributes loaded editor version labels to the read-only `sbox-cli instance_status` response when a running instance is discoverable. It keeps installed fingerprints independent and queries work without an editor.

## Query and interpret results

| Tool | What it provides |
| --- | --- |
| `knowledge_status` | Selected and indexed builds, staleness, editor discovery, and independent source revisions. Set `includeBuilds: true` for retained IDs. |
| `refresh_knowledge` | Fingerprint the selected installation again or request an online refresh. Use `scope: "installed"`, `"online"`, or `"all"`. Poll status after a background request. |
| `lookup_api` | Exact installed signatures and XML entries. Supply `fullName` and a member name for overloads or its complete `M:` ID for one overload. Optional `assembly` disambiguates types and `build` selects a retained digest. |
| `api_availability` | Accessibility, editor reference scope, and sandbox evidence. Installed assembly-wide allow-list evidence does not certify a concrete C# usage. |
| `get_managed_source` | Pinned managed source by repository path or unambiguous filename. Supply `fullName` and `member` to resolve installed source-location attributes when present. |
| `diff_api` | Added, removed, changed, and obsolete symbols across retained builds. Set `fullName` to focus on a type. |
| `smoke_api` | Compare a symbol's installed metadata across named engine installations. Reports unavailable engines independently and lists declaration changes from the first usable build. Use `format: "markdown"` to share the result without engine paths or raw error messages. |

For a smoke test outside an agent, run `npm run smoke:api -- --type Sandbox.PhysicsWorld --engine release --engine staging --engine sbox-public`. The names `release` and `staging` resolve automatically when a single installed Steam build matches. Explicit aliases take precedence. Use `--member` with a name or exact XML documentation ID for an overload. Exit code `0` means agreement across distinct builds, `1` means differences, and `2` means insufficient coverage or an invocation error. A source checkout needs a built `game/bin/managed` directory. The API smoke check reads installed metadata. For behavioral regressions, run the same controlled reproduction on each authorized engine build and record the outcome alongside its digest.

To save a shareable result, run `npm run --silent smoke:api -- --type Sandbox.PhysicsWorld --format markdown > smoke-report.md`. The report records full build fingerprints, signature changes from the first usable build, and missing coverage. JSON is the default format for tooling and retains local diagnostic details.

Exact sandbox outcomes can be supplied through a local `accessEvidence` JSON file referenced in `knowledge.local.json`. Record controlled results from the engine compiler for the exact context. The evidence must carry `buildId`, `compilerSha256` from `knowledge_status`, and a `symbols` map keyed by `assembly/XML-doc-ID`. Each value carries `outcome` (`allowed` or `denied`) and an `evidence` description. Evidence for another build is ignored. Public visibility and a broad allow-list entry remain separate from a confirmed compiler outcome. [Facepunch API whitelist](https://sbox.game/dev/doc/code/code-basics/api-whitelist)

## Refresh and recover

Install scans run at startup and about every 15 seconds in a long-lived session. File stamps trigger the slower fingerprint check. SQLite serializes writers, and readers see completed snapshots through an atomically replaced pointer. A failed refresh leaves the previous snapshot available with stale provenance. `SBOX_KNOWLEDGE_CACHE` overrides the ignored `.knowledge-cache` directory. Use a local filesystem that supports SQLite locking and atomic rename.

Installed snapshots use a disk-backed SQLite symbol index. A fresh connection reads individual types and reuses the indexed keyword search. Retained JSON snapshots remain readable and the selected one can migrate automatically. Keyword queries leave the model unloaded. Semantic search still uses the repository's embedding model in the agent-launched MCP process, shares the load across concurrent requests in that process, and unloads after five idle minutes. Closing the MCP process also releases it.

Official synchronization starts after initialization and checks about every six hours. `docs/sources.txt` supplies Markdown repositories and `examples/repos.txt` supplies Git examples. The schema pipeline looks for the official download link, then uses the upstream Playwright helper when the site serves the link only after rendering. Run `npx playwright install chromium` if Chromium is missing, or configure an official HTTPS `schemaUrl`. Documentation, examples, and schema stay unmatched unless build correspondence is established. The engine source can match when its published Git revision resolves the installed release's commit hint. A matched managed revision covers the available managed source.

Set `SBOX_KNOWLEDGE_OFFLINE=1` to disable automatic downloads and remote model use. Installed queries, previously cached Git source and docs, and retained API comparisons continue to work. Keep engine binaries, `knowledge.local.json`, build outputs, and generated cache contents local. Update upstream with `git fetch upstream`, rebase or merge deliberately, then rerun staged verification before deploying the refreshed server.

## Windows acceptance on 2 December 2026

- Upstream `b9e66b85df4d9d53780f38b9514dc59f1eb34d3b` stays available as `upstream/main`. The implementation starts at `6304fdc31b505b3c8fcd595b460f47e1155d9077` on the fork's `build-aware-indexing` branch. The upstream `package.json` ISC declaration and Git author history are retained. The checkout keeps its pre-existing `index/.api-meta.json` edit outside those commits.
- The deployed Windows installation selected staging `26.12.02-1175b36`, Steam build `27098548`, fingerprint `e763bc0476ecda94d0595db0878158872788ed2706c347b748c2a9e6aea56bc9`. No running s&box instance was reported. Installed queries covered `Rigidbody`, `PhysicsWorld`, `BaseGameMount`, the exact `ModelRenderer.GetAttachmentObject(System.String)` overload, and `Editor.SceneEditorSession.Selection`.
- The upstream STDIO checkpoint answered `search_api` before deployment. Its copy is locally under `.knowledge-cache/upstream-b9e66b8/dist`. `npm test` exercised two concurrent agents, unchanged inputs, a build change, an interrupted writer, a failed extraction retaining the prior snapshot, offline lookup, overloads, removals, obsolescence, editor availability, and unmatched-source reporting.
- Online refresh indexed the official schema (`f40d72d5e37b`), Facepunch docs (`a81e1340a007`), public managed source (`233b0756dcbc`), and all seven configured examples. An interrupted example checkout recovered through a fresh cache directory. The installed staging commit hint had no matching public Git commit, so the managed source query identified the pinned public revision as unmatched.
- Codex and Antigravity retain their registered STDIO path. Claude Code now uses its user-scope registration at the same path. The prior entry was local to the tooling checkout, which made it invisible from other project directories. The shared s&box bootstrap skill now routes API-dependent work through `knowledge_status`.

| Agent | Verified behavior |
| --- | --- |
| Codex | A fresh CLI session used the registered `api_availability` tool for `Sandbox.PhysicsWorld`. |
| Antigravity | A headless CLI session used `api_availability` for `Editor.SceneEditorSession.Selection` with permission granted for that single tool in the test session. |
| Claude Code | The user-scope connection and new tool list were verified outside the checkout. An SDK query using that registered entry returned the exact `BaseGameMount.IsMounted` property. Native tool use is pending Claude Code sign-in because its OAuth session expired. |
