import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { parse } from "node-html-parser";
import { buildDocsIndex, readSources } from "../docs/build-docs-index.js";
import { publishJson, readJson, runWorker, withStage } from "./cache.js";
import { cache, configuration, digest, discover, dotnet, exec, root } from "./engine.js";
import type { Build } from "./installed.js";
import { nextSourceCheck, sourceDue, sourceScanInterval } from "./source-schedule.js";

type Source = { name: string; url: string; kind: "docs" | "engine" | "example"; subdir?: string; branch?: string };
interface Revision {
  name: string;
  kind: Source["kind"] | "schema";
  url?: string;
  revision?: string;
  checkedAt: string;
  updatedAt?: string;
  error?: string;
  etag?: string;
  gitDirectory?: string;
  matchedEngineCommit?: string;
  engineMatches?: Record<string, string>;
  sourceKey?: string;
  contentKey?: string;
  engineHint?: string;
  failures?: number;
}
interface OnlineState { sources: Record<string, Revision> }
interface SourceJob {
  name: string;
  kind: Revision["kind"];
  url: string;
  key: string;
  hint?: string;
  update: (previous?: Revision) => Promise<Partial<Revision>>;
}

const online = join(cache, "online");
const statePath = join(online, "sources.json");
const gitRoot = join(online, "git");
const files = join(online, "snapshots");
const schemaPage = "https://sbox.game/api/schema";
const engineRepo = "https://github.com/Facepunch/sbox-public";
const schemaPipeline = join(root, "pipeline/SboxKnowledgePipeline/bin/Release/net10.0/SboxKnowledgePipeline.dll");
const offline = process.env.SBOX_KNOWLEDGE_OFFLINE === "1";
let latest: OnlineState = { sources: {} };
let pending: { task: Promise<void>; force: boolean } | undefined;
let lastError: string | undefined;
let onDiskStamp = "";

function sources(): Source[] {
  const docs = readSources().map(s => ({ ...s, kind: "docs" as const }));
  const engine: Source = { name: "sbox-public", kind: "engine", url: engineRepo, subdir: "engine" };
  const examples = readFileSync(join(root, "examples/repos.txt"), "utf8").split(/\r?\n/).flatMap(raw => {
    const match = raw.trim().match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/tree\/([\w.-]+)\/(.+))?\/?$/i);
    if (!match) return [];
    const [, owner, repo, branch, subdir] = match;
    return [{ name: `example-${subdir ? posix.basename(subdir) : repo}`, kind: "example" as const,
      url: `https://github.com/${owner}/${repo}`, branch, subdir }];
  });
  return [...docs, engine, ...examples];
}

const repoKey = (source: Source) => `${source.name}-${digest(source.url).slice(0, 12)}`;
function repoPath(source: Source, previous?: Revision): string {
  const key = repoKey(source);
  const candidate = previous?.gitDirectory;
  const suffix = candidate?.startsWith(`${key}-`) ? candidate.slice(key.length + 1) : "";
  return join(gitRoot, suffix && /^[a-f0-9]{32}$/.test(suffix) ? candidate! : key);
}
const revisionPath = (source: string, revision: string) => join(files, source, revision);

async function git(args: string[], cwd: string, timeout = 90_000, noLazyFetch = false): Promise<string> {
  const { stdout } = await exec("git", ["-c", "core.longpaths=true", ...args], { cwd, timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...(noLazyFetch ? { GIT_NO_LAZY_FETCH: "1" } : {}) } });
  return stdout;
}

function sparsePaths(source: Source): string[] {
  const prefix = source.subdir ? `/${source.subdir}/` : "/";
  const suffixes = source.kind === "docs" ? ["md", "html", "htm"] : ["cs", "razor", "md", "sbproj"];
  return suffixes.map(ext => `${prefix}**/*.${ext}`);
}

async function updateGit(source: Source, previous: Revision | undefined, hint?: string): Promise<Partial<Revision>> {
  if (!/^[\w.-]+$/.test(source.name) || !source.url.startsWith("https://github.com/")) throw new Error("Expected a configured HTTPS GitHub source");
  if (source.subdir && !validPath(source.subdir)) throw new Error("Invalid configured source directory");
  const existing = repoPath(source, previous);
  const interrupted = existsSync(join(existing, ".git", "index.lock"));
  // A killed Git process can leave its index locked. Build another cache
  // checkout and publish its location only after it works.
  const gitDirectory = interrupted ? `${repoKey(source)}-${randomUUID().replace(/-/g, "")}` : posix.basename(existing.replace(/\\/g, "/"));
  const repo = join(gitRoot, gitDirectory);
  const ref = source.branch ? `refs/heads/${source.branch}` : "HEAD";
  if (!existsSync(join(repo, ".git"))) {
    await mkdir(gitRoot, { recursive: true });
    await withStage(gitRoot, async stage => {
      const checkout = join(stage, "checkout");
      await git(["clone", "--depth=1", "--filter=blob:none", "--no-checkout", ...(source.branch ? ["--branch", source.branch] : []),
        "--", source.url, checkout], gitRoot);
      await git(["sparse-checkout", "set", "--no-cone", "--", ...sparsePaths(source)], checkout);
      await rename(checkout, repo);
    });
  }
  const revision = (await git(["ls-remote", "--exit-code", "origin", ref], repo, 20_000)).trim().split(/\s+/)[0];
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error("Source did not return a full commit ID");
  if (interrupted || previous?.revision !== revision || !existsSync(join(repo, ".git", "index"))) {
    await git(["sparse-checkout", "set", "--no-cone", "--", ...sparsePaths(source)], repo);
    await git(["fetch", "--depth=1", "--filter=blob:none", "origin", revision], repo);
    await git(["checkout", "--detach", revision], repo);
  }
  if (source.kind === "docs") {
    const path = join(revisionPath(source.name, revision), "docs.json");
    if (!existsSync(path)) {
      await mkdir(revisionPath(source.name, revision), { recursive: true });
      await publishJson(path, buildDocsIndex([source], () => repo));
    }
  }
  const engineMatches = { ...(interrupted ? undefined : previous?.engineMatches) };
  let matchedEngineCommit: string | undefined;
  if (source.kind === "engine" && hint && /^[a-f0-9]{7,40}$/.test(hint)) {
    // A release may refer to a commit outside the public repository (e.g. staging PR builds).
    if (revision.startsWith(hint)) matchedEngineCommit = revision;
    else if (!interrupted && engineMatches[hint]) matchedEngineCommit = engineMatches[hint];
    else if (!interrupted && previous?.matchedEngineCommit?.startsWith(hint)) matchedEngineCommit = previous.matchedEngineCommit;
    else {
      try {
        const response = await fetch(`https://api.github.com/repos/Facepunch/sbox-public/commits/${hint}`, { signal: AbortSignal.timeout(10_000) });
        if (response.ok) {
          const { sha } = await response.json() as { sha?: string };
          if (sha && /^[a-f0-9]{40}$/.test(sha) && sha.startsWith(hint)) {
            await git(["fetch", "--depth=1", "--filter=blob:none", "origin", sha], repo);
            await git(["checkout", "--detach", sha], repo);
            await git(["checkout", "--detach", revision], repo);
            matchedEngineCommit = sha;
          }
        }
      } catch { /* Source remains available as unmatched public source. */ }
    }
  }
  if (matchedEngineCommit && hint) {
    await git(["update-ref", `refs/knowledge-builds/${matchedEngineCommit}`, matchedEngineCommit], repo);
    engineMatches[hint] = matchedEngineCommit;
  }
  return { revision, gitDirectory, matchedEngineCommit, engineMatches: source.kind === "engine" ? engineMatches : undefined };
}

function officialSchemaUrl(input: string): string | undefined {
  try {
    const url = new URL(input, schemaPage);
    if (url.protocol === "https:" && !url.username && !url.password && !url.port &&
      ["sbox.game", "cdn.sbox.game", "files.facepunch.com"].includes(url.hostname)) return url.href;
  } catch { /* Ignore malformed links. */ }
}

async function updateSchema(previous?: Revision): Promise<Partial<Revision>> {
  if (!existsSync(schemaPipeline)) throw new Error("Official schema pipeline missing. Run npm run build:metadata.");
  const override = configuration().schemaUrl;
  let url = override && officialSchemaUrl(override);
  if (override && !url) throw new Error("Expected an official HTTPS schema URL");
  if (!url) {
    const page = await fetch(schemaPage, { signal: AbortSignal.timeout(15_000) });
    if (!page.ok) throw new Error(`Schema discovery returned HTTP ${page.status}`);
    url = parse(await page.text()).querySelectorAll("a").filter(a => /api\.json/i.test(a.text))
      .map(a => officialSchemaUrl(a.getAttribute("href") ?? ""))
      .find(href => href && new URL(href).pathname.endsWith(".json"));
  }
  if (!url) {
    const { findRenderedSchemaLink } = await import("../fetch-link.js");
    url = officialSchemaUrl(await findRenderedSchemaLink());
  }
  if (!url) throw new Error("Official schema page has no direct JSON download link");
  const previousPath = previous?.revision && revisionPath("official-schema", previous.revision);
  const hasPrevious = previousPath && existsSync(join(previousPath, "types.json")) && existsSync(join(previousPath, "index.json"));
  const etag = hasPrevious && previous?.url === url ? previous.etag : undefined;
  const response = await fetch(url, { signal: AbortSignal.timeout(45_000), headers: etag ? { "If-None-Match": etag } : undefined });
  if (response.status === 304 && hasPrevious && previous) return { revision: previous.revision, url, etag };
  if (!response.ok || !officialSchemaUrl(response.url)) throw new Error(`Schema download failed (HTTP ${response.status})`);
  const body = await response.text();
  const revision = digest(body);
  const path = revisionPath("official-schema", revision);
  const info = { revision, url, etag: response.headers.get("etag") ?? undefined };
  if (previous?.revision === revision && hasPrevious) return info;
  if (!existsSync(join(path, "types.json"))) {
    const parent = join(files, "official-schema");
    await withStage(parent, async stage => {
      const input = join(stage, "api.json");
      const output = join(stage, "index");
      await writeFile(input, body);
      await exec(dotnet, [schemaPipeline, "--snapshot", input, output, url], { timeout: 120_000, windowsHide: true });
      if (!existsSync(join(output, "types.json")) || !existsSync(join(output, "index.json"))) throw new Error("Pipeline produced an incomplete index");
      await rename(output, path);
    });
  }
  return info;
}

function dueJobs(state: OnlineState, force: boolean): SourceJob[] {
  const hint = discover().selected?.sourceCommitHint;
  const now = Date.now();
  const queue: SourceJob[] = [
    { name: "official-schema", kind: "schema", url: schemaPage, key: digest(configuration().schemaUrl ?? schemaPage), update: updateSchema },
    ...sources().map(spec => ({ ...spec, key: digest(JSON.stringify(spec)), hint: spec.kind === "engine" ? hint : undefined,
      update: (previous?: Revision) => updateGit(spec, previous, spec.kind === "engine" ? hint : undefined) })),
  ];
  return queue.filter(job => sourceDue(state.sources[job.name], job.key, job.hint, now, force));
}

export async function writeOnline(force: boolean): Promise<void> {
  const state = await readJson<OnlineState>(statePath) ?? { sources: {} };
  const queue = dueJobs(state, force);
  if (!queue.length) return;
  const next: OnlineState = { sources: { ...state.sources } };
  let publication: Promise<void> = Promise.resolve();
  await mkdir(online, { recursive: true });
  for (let i = 0; i < queue.length; i += 3) {
    await Promise.all(queue.slice(i, i + 3).map(async job => {
      const previous = next.sources[job.name];
      const previousContent = previous?.contentKey === job.key || previous?.sourceKey === undefined ? previous : undefined;
      const attempt = { name: job.name, kind: job.kind, sourceKey: job.key, engineHint: job.hint };
      try {
        const updated = await job.update(previousContent);
        const checkedAt = new Date().toISOString();
        next.sources[job.name] = { ...previous, ...attempt, url: job.url, checkedAt,
          ...updated, contentKey: job.key, failures: undefined, error: undefined,
          updatedAt: updated.revision === previous?.revision ? previous?.updatedAt : checkedAt };
      } catch (error) {
        const failure = error as Error & { stderr?: string; killed?: boolean };
        const errorText = failure.killed ? `${job.name} refresh timed out` : failure.stderr?.trim() || failure.message;
        const sameJob = previous?.sourceKey === job.key && previous?.engineHint === job.hint;
        next.sources[job.name] = { ...previous, ...attempt, url: previous?.url ?? job.url, checkedAt: new Date().toISOString(),
          failures: sameJob ? (previous?.failures ?? 0) + 1 : 1,
          error: errorText.split("\n").filter(Boolean).slice(-3).join(" ").slice(0, 360) || "Source update failed" };
      }
      // Each finished source is durable even if another update is slow or interrupted.
      const completed: OnlineState = { sources: { ...next.sources } };
      publication = publication.then(() => publishJson(statePath, completed));
      await publication;
    }));
  }
}

export async function readOnline(): Promise<void> {
  const state = await readJson<OnlineState>(statePath);
  if (state) latest = state;
}

export function readOnlineIfChanged(): void {
  try {
    const raw = readFileSync(statePath, "utf8");
    if (raw !== onDiskStamp) {
      latest = JSON.parse(raw) as OnlineState;
      onDiskStamp = raw;
    }
  } catch { /* Legacy sources remain available before the first successful sync. */ }
}

export function refreshOnline(force = false): Promise<void> {
  if (offline) return Promise.resolve();
  if (pending) return force && !pending.force ? pending.task.then(() => refreshOnline(true)) : pending.task;
  if (!force) {
    readOnlineIfChanged();
    try { if (!dueJobs(latest, false).length) return Promise.resolve(); }
    catch (error) { lastError = (error as Error).message; return Promise.resolve(); }
  }
  const task = runWorker("online", ["online", String(force)]).then(async () => {
    await readOnline();
    lastError = undefined;
  }).catch(error => { lastError = (error as Error).message; }).finally(() => { pending = undefined; });
  pending = { task, force };
  return task;
}

export function startOnline(): void {
  void readOnline().catch(error => { lastError = (error as Error).message; });
  if (offline) return;
  setTimeout(() => { void refreshOnline(); }, 2000).unref();
  setInterval(() => { void refreshOnline(); }, sourceScanInterval).unref();
}

export function onlineStatus(build?: Build) {
  readOnlineIfChanged();
  return { offline, refreshing: !!pending, lastError,
    sources: Object.values(latest.sources).map(({ sourceKey, contentKey, ...source }) => ({ ...source,
      nextCheckAt: new Date(nextSourceCheck(source)).toISOString(), correspondence: correspondence(source, build) })) };
}

function matchedRevision(source: Revision, build?: Build): string | undefined {
  const hint = build?.sourceCommitHint;
  if (source.kind !== "engine" || !hint) return;
  return source.engineMatches?.[hint] ?? (source.matchedEngineCommit?.startsWith(hint) ? source.matchedEngineCommit : undefined);
}

function correspondence(source: Revision, build?: Build): string {
  return matchedRevision(source, build) ? "installed source revision available" : "unmatched to installed build";
}

export function onlineDocsPaths(): string[] {
  readOnlineIfChanged();
  return Object.values(latest.sources).flatMap(source => source.kind === "docs" && source.revision ?
    [join(revisionPath(source.name, source.revision), "docs.json")] : []);
}

export function onlineApiPath(): string | undefined {
  readOnlineIfChanged();
  const schema = latest.sources["official-schema"];
  return schema?.revision ? revisionPath(schema.name, schema.revision) : undefined;
}

export function sourceProvenance(name: string, build?: Build): string {
  const entry = latest.sources[name];
  return entry?.revision ? `${name} @ ${entry.revision.slice(0, 12)} · ${correspondence(entry, build)}` : `${name} · older local content, revision unrecorded`;
}

function validPath(path: string): boolean {
  return !!path && !path.includes("\\") && !path.includes(":") && !path.includes("\0") &&
    path.split("/").every(part => !!part && part !== "." && part !== ".." && part !== ".git");
}

export async function managedSource(path: string, build: Build | undefined, name = "sbox-public", startLine = 1, limit = 150): Promise<string> {
  readOnlineIfChanged();
  const spec = sources().find(item => item.name === name && item.kind !== "docs");
  const source = latest.sources[name];
  if (!spec || !source?.revision) return `No managed source snapshot is available for ${name}.`;
  if (!validPath(path) || !/\.(cs|razor)$/i.test(path)) throw new Error("Supply a repository-relative .cs or .razor path or filename");
  const matched = matchedRevision(source, build);
  const revision = matched ?? source.revision;
  const repo = repoPath(spec, source);
  const entries = async () => (await git(["ls-tree", "-r", "--name-only", revision, "--", spec.subdir ?? "."], repo, 10_000, true)).split(/\r?\n/);
  if (!path.includes("/")) {
    const candidates = (await entries()).filter(candidate => posix.basename(candidate) === path);
    if (candidates.length !== 1) return `Source ${name} @ ${revision} · ${matched ? "matched source revision" : "unmatched online source"}\n${candidates.slice(0, 40).join("\n") || "No matching managed source file."}`;
    path = candidates[0];
  }
  if (spec.subdir && !path.startsWith(`${spec.subdir}/`)) throw new Error(`Use a path under ${spec.subdir}/`);
  let raw: string;
  try { raw = await git(["show", `${revision}:${path}`], repo, 12_000, true); }
  catch { return `File is unavailable in cached managed source: ${name} @ ${revision} · ${path}`; }
  const lines = raw.split(/\r?\n/);
  const content = lines.slice(startLine - 1, startLine - 1 + limit).map((line, i) => `${startLine + i}: ${line}`).join("\n");
  return `${name} @ ${revision} · ${path} · ${matched ? "matched installed source revision" : "unmatched online source"}\n${content}`;
}
