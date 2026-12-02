import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import test from "node:test";
import { connect } from "./mcp-client.mjs";

const exec = promisify(execFile);
const candidate = resolve("dist-candidate/server-stdio.js");
const dotnet = process.env.SBOX_KNOWLEDGE_DOTNET ?? "dotnet";
const sha = value => createHash("sha256").update(value).digest("hex");
const readJson = async path => JSON.parse(await readFile(path, "utf8"));
const status = async mcp => JSON.parse(await mcp.query("knowledge_status", { includeBuilds: true }));
const resultJson = result => JSON.parse(result.slice(result.indexOf("\n") + 1));

async function until(read, condition, timeout = 30_000) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (condition(value)) return value;
    if (Date.now() >= end) throw new Error(`Condition did not settle: ${JSON.stringify(value)}`);
    await delay(130);
  }
}

async function buildFixture(base, name, source) {
  const project = join(base, `${name}-project`);
  const out = join(base, name);
  await mkdir(project);
  await writeFile(join(project, "Fixture.csproj"), `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup>
    <TargetFramework>net10.0</TargetFramework><AssemblyName>${name}</AssemblyName>
    <GenerateDocumentationFile>true</GenerateDocumentationFile><NoWarn>CS1591</NoWarn>
    </PropertyGroup></Project>`);
  await writeFile(join(project, "Fixture.cs"), source);
  await exec(dotnet, ["build", project, "--output", out, "--nologo", "-p:NuGetAudit=false"], { timeout: 90_000 });
  return out;
}

async function installAssembly(from, managed, name) {
  for (const ext of ["dll", "xml"]) {
    const file = join(managed, `${name}.${ext}`);
    await copyFile(join(from, `${name}.${ext}`), `${file}.new`);
    await rename(`${file}.new`, file);
  }
}

test("STDIO build refresh, exact API evidence, concurrent writers and failure recovery", { timeout: 120_000 }, async t => {
  const parent = resolve(".knowledge-cache");
  await mkdir(parent, { recursive: true });
  const tmp = await mkdtemp(join(parent, "regression-"));
  const sessions = [];
  t.after(async () => {
    await Promise.all(sessions.map(session => session.close()));
    await rm(tmp, { force: true, recursive: true });
  });
  const fixtures = ["one", "two", "editor"].map(name => join(tmp, name));
  await Promise.all(fixtures.map(path => mkdir(path)));
  const fixture = second => `using System;
    namespace Sandbox;
    public class Base { }
    public interface IPublic { }
    public ${second ? "sealed " : ""}class Fixture<T> : Base, IPublic where T : class, new() {
      /// <summary>Integer overload</summary>
      ${second ? '[Obsolete("Use the other overload")]' : ""}
      public string Fire(int v) => "";
      /// <summary>String overload</summary>
      public string Fire(string v) => "";
      public U Build<U>(ref U input) where U : struct => input;
      public int Value { get; private set; }
      public ${second ? "readonly " : ""}int Settings;
      public Base Parent;
      public event Action Updated;
      ${second ? "public void Added() { }" : "public void Removed() { }"}
      private void Hidden() { }
    }`;
  const [one, two, editor] = await Promise.all([
    buildFixture(fixtures[0], "Sandbox.Engine", fixture(false)),
    buildFixture(fixtures[1], "Sandbox.Engine", fixture(true)),
    buildFixture(fixtures[2], "Sandbox.Tools", "namespace Editor; public class Selection { public int Count {get;} }"),
  ]);
  const engine = join(tmp, "steamapps", "common", "sbox");
  const managed = join(engine, "bin", "managed");
  const other = join(tmp, "alternate");
  const otherManaged = join(other, "bin", "managed");
  await Promise.all([mkdir(managed, { recursive: true }), mkdir(otherManaged, { recursive: true })]);
  await Promise.all([installAssembly(one, managed, "Sandbox.Engine"), installAssembly(editor, managed, "Sandbox.Tools"), installAssembly(two, otherManaged, "Sandbox.Engine")]);
  const version = join(engine, ".version");
  const manifest = join(tmp, "steamapps", "appmanifest_590830.acf");
  const setManifest = build => writeFile(manifest, `"AppState" { "appid" "590830" "installdir" "sbox" "buildid" "${build}" "UserConfig" { "BetaKey" "staging" } }`);
  await writeFile(version, "26.01.01-abcdef1\n100\nbuild-pr\n");
  await setManifest("1000");
  const config = join(tmp, "config.json");
  const local = { installation: "test", installations: { test: engine, alternate: other }, steamLibraries: [tmp] };
  await writeFile(config, JSON.stringify(local));
  const cacheRoot = join(tmp, "cache");
  const cache = join(cacheRoot, "v1");
  const env = { SBOX_KNOWLEDGE_CONFIG: config, SBOX_KNOWLEDGE_CACHE: cacheRoot, SBOX_KNOWLEDGE_OFFLINE: "1",
    SBOX_KNOWLEDGE_POLL_MS: "200", SBOX_ENGINE_PATH: undefined, FACEPUNCH_ENGINE: undefined };

  const client = async options => {
    const mcp = await connect(candidate, { ...env, ...options });
    sessions.push(mcp);
    return mcp;
  };
  const [a, b] = await Promise.all([client(), client()]);
  assert.equal(a.client.getServerVersion().name, "sbox-knowledge-mcp");
  const names = (await a.client.listTools()).tools.map(tool => tool.name);
  for (const name of ["search_api", "get_type", "find_usages", "find_by_attribute", "get_examples", "get_sbox_source", "search_docs", "get_doc"]) assert.ok(names.includes(name));
  const [first, concurrent] = await Promise.all([a, b].map(session => until(() => status(session), result => result.installed.current)));
  const oldBuild = first.installed.indexedBuild;
  assert.equal(oldBuild.id, concurrent.installed.indexedBuild.id);
  assert.equal(first.indexedBuilds.length, 1);
  assert.equal(first.online.offline, true);
  assert.deepEqual(first.installations.installations.flatMap(item => item.aliases).sort(), ["alternate", "test"]);
  assert.equal(oldBuild.branch, "staging");
  assert.equal(oldBuild.steamBuildId, "1000");
  const [slot] = await readdir(join(cache, "installed"));
  const pointer = join(cache, "installed", slot, "current.json");
  const original = await readFile(pointer, "utf8");
  const buildDir = join(cache, "installed", slot, "builds");
  const type = "Sandbox.Fixture`1";
  const overload = `M:${type}.Fire(System.Int32)`;
  const lookup = await a.query("lookup_api", { fullName: type, member: overload });
  assert.match(lookup, /confirmed installed metadata/);
  const exact = resultJson(lookup);
  assert.equal(exact.matchedMembers, 1);
  assert.equal(exact.members[0].Documentation.Summary, "Integer overload");
  assert.equal(exact.members[0].Parameters[0].Type, "System.Int32");
  assert.deepEqual(exact.type.interfaces, ["Sandbox.IPublic"]);
  assert.match(exact.type.genericParameters[0].Flags, /DefaultConstructorConstraint/);
  const overloads = resultJson(await b.query("lookup_api", { fullName: type, member: "Fire" })).members;
  assert.equal(overloads.length, 2);
  assert.match((await a.query("api_availability", { fullName: "Editor.Selection" })), /editor-only API/);
  assert.match((await a.query("api_availability", { fullName: type, member: "Hidden" })), /internal implementation/);
  assert.match((await a.query("api_availability", { fullName: type, member: "Fire" })), /unverified by sandbox compiler policy/);
  assert.match((await a.query("lookup_api", { fullName: type, member: "Value" })), /"set":\s*\{[^}]*"visibility": "private"/);
  assert.match((await a.query("search_api", { query: "Fixture", kind: "type" })), /Sandbox\.Fixture/);
  assert.match(await a.query("find_usages", { fullName: "Sandbox.Base" }), /Type of field .*Fixture`1\.Parent/);
  assert.match(await a.query("find_by_attribute", { attribute: "Sandbox.Base" }), /Sandbox\.Fixture/);
  assert.match((await readJson(join(buildDir, oldBuild.id, "build.json"))).payload, /^api\..+\.sqlite$/);
  await delay(420);
  assert.deepEqual(await readdir(buildDir), [oldBuild.id]);
  assert.equal(await readFile(pointer, "utf8"), original);

  const matrix = JSON.parse(await a.query("smoke_api", { fullName: type, member: overload, engines: ["test", "alternate", "unavailable-public"] }));
  assert.equal(matrix.verdict, "differences-found");
  assert.equal(matrix.distinctBuilds, 2);
  assert.equal(matrix.complete, false);
  assert.deepEqual(matrix.outcomes.map(result => result.status), ["present", "present", "unavailable"]);
  assert.equal(matrix.baseline.build, oldBuild.id);
  assert.equal(matrix.comparisons.length, 1);
  assert.ok(matrix.comparisons[0].changed.details.some(item => item.fields.includes("sealed")));
  assert.ok(matrix.comparisons[0].newlyObsolete.ids.includes(`Sandbox.Engine/${overload}`));
  const markdown = await a.query("smoke_api", { fullName: type, member: overload, engines: ["test", "alternate", join(tmp, "unavailable-public")], format: "markdown" });
  assert.match(markdown, /# s&box API smoke report/);
  assert.match(markdown, new RegExp(oldBuild.id));
  assert.match(markdown, /Newly obsolete/);
  assert.match(markdown, /Installation 3/);
  assert.ok(!markdown.includes(tmp));
  assert.equal((await status(a)).installed.indexedBuild.id, oldBuild.id);

  // Interrupt a queued writer while the previous snapshot is the published one.
  const lockPath = join(cache, "locks", `installed-${slot}.sqlite`);
  const held = new DatabaseSync(lockPath);
  held.exec("BEGIN IMMEDIATE");
  const queued = spawn(process.execPath, [resolve("dist-candidate/knowledge/worker.js"), lockPath, "installed", slot,
    JSON.parse(original).stamp, "true"], { windowsHide: true, stdio: "ignore", env: Object.fromEntries(Object.entries({ ...process.env, ...env }).filter(([, value]) => value !== undefined)) });
  try {
    await delay(650);
    assert.equal(queued.exitCode, null);
    const exit = once(queued, "exit");
    assert.equal(queued.kill(), true);
    await exit;
    assert.equal(await readFile(pointer, "utf8"), original);
  } finally { held.close(); }

  // An extraction error after reading valid assemblies still cannot publish a partial generation.
  const corrupt = join(managed, "Sandbox.ZCorrupt.dll");
  await writeFile(corrupt, "not a PE file");
  const failed = await until(() => status(a), result => result.installed.state === "stale" && result.installed.lastError);
  assert.equal(failed.installed.indexedBuild.id, oldBuild.id);
  assert.equal(await readFile(pointer, "utf8"), original);
  assert.match(await a.query("get_type", { fullName: type }), /last indexed metadata \(stale or refreshing\)/);
  await rm(corrupt);
  await until(() => status(a), result => result.installed.current);

  await writeFile(version, "26.01.02-bcdef12\n101\nbuild-pr\n");
  await setManifest("1001");
  await installAssembly(two, managed, "Sandbox.Engine");
  const updated = await until(() => status(a), result => result.installed.current && result.installed.indexedBuild.steamBuildId === "1001");
  const newBuild = updated.installed.indexedBuild;
  assert.notEqual(newBuild.id, oldBuild.id);
  const diff = JSON.parse(await a.query("diff_api", { from: oldBuild.id, to: newBuild.id, fullName: type }));
  assert.deepEqual(diff.removed.ids, [`Sandbox.Engine/M:${type}.Removed`]);
  assert.deepEqual(diff.newlyObsolete.ids, [`Sandbox.Engine/${overload}`]);
  assert.ok(diff.changed.details.find(entry => entry.id === `Sandbox.Engine/T:${type}`).fields.includes("sealed"));
  assert.ok(diff.changed.details.find(entry => entry.id === `Sandbox.Engine/F:${type}.Settings`).fields.includes("readonly"));
  assert.match(await a.query("lookup_api", { fullName: type, build: oldBuild.id, member: "Removed" }), /"matchedMembers": 1/);

  const published = join(buildDir, newBuild.id, "build.json");
  const descriptor = await readJson(published);
  const damaged = join(buildDir, newBuild.id, descriptor.payload ?? "assemblies.json");
  await writeFile(damaged, "[");
  await writeFile(corrupt, "not a PE file");
  const restart = await client();
  const recovery = await until(() => status(restart), result => result.installed.state === "stale" && result.installed.lastError);
  assert.equal(recovery.installed.indexedBuild.id, oldBuild.id);
  assert.match(await restart.query("lookup_api", { fullName: type, member: "Removed" }), /last indexed metadata/);
  await rm(corrupt);
  const repaired = JSON.parse(await restart.query("refresh_knowledge", { wait: true }));
  assert.equal(repaired.installed.current, true);
  assert.equal(repaired.installed.indexedBuild.id, newBuild.id);
  assert.notEqual((await readJson(published)).payload, descriptor.payload);
  assert.equal(await readFile(damaged, "utf8"), "[");

  await writeFile(pointer, "{");
  const rebuiltPointer = JSON.parse(await restart.query("refresh_knowledge", { wait: true }));
  assert.equal(rebuiltPointer.installed.current, true);
  assert.equal((await readJson(pointer)).id, newBuild.id);

  const online = join(cache, "online");
  const url = "https://github.com/Facepunch/sbox-public";
  const sourceDir = join(online, "git", `sbox-public-${sha(url).slice(0, 12)}`);
  await mkdir(join(sourceDir, "engine"), { recursive: true });
  await writeFile(join(sourceDir, "engine", "Fixture.cs"), "// Pinned Git source\n");
  const git = async (...args) => (await exec("git", args, { cwd: sourceDir })).stdout.trim();
  await git("init", "-q");
  await git("add", "engine/Fixture.cs");
  await git("-c", "user.name=Index fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "Fixture source");
  const revision = await git("rev-parse", "HEAD");
  await writeFile(join(online, "sources.json"), JSON.stringify({ sources: { "sbox-public": { kind: "engine", name: "sbox-public", url,
    revision, checkedAt: new Date().toISOString(), matchedEngineCommit: revision } } }));
  const source = await a.query("get_managed_source", { path: "Fixture.cs" });
  assert.match(source, /unmatched online source/);
  assert.match(source, /Pinned Git source/);
  assert.equal((await status(a)).online.sources[0].correspondence, "unmatched to installed build");

  const alternate = await client({ SBOX_ENGINE_PATH: "alternate" });
  const alternateStatus = await until(() => status(alternate), result => result.installed.current);
  assert.equal(alternateStatus.installed.selected.aliases[0], "alternate");
  assert.equal(alternateStatus.installed.indexedBuild.steamBuildId, undefined);
  const same = JSON.parse(await alternate.query("smoke_api", { fullName: type, member: overload, engines: ["test", "alternate"] }));
  assert.equal(same.complete, true);
  assert.equal(same.verdict, "consistent");

  const sourceEnv = Object.fromEntries(Object.entries({ ...process.env, ...env, SBOX_KNOWLEDGE_CACHE: join(tmp, "source-cache") })
    .filter(([, value]) => value !== undefined));
  await assert.rejects(exec(process.execPath, ["--import", "tsx", resolve("src/knowledge/smoke.ts"), "--type", type, "--engine", "test", "--format", "markdown"],
    { env: sourceEnv, timeout: 25_000 }), error => {
    assert.equal(error.code, 2);
    assert.match(error.stdout, /# s&box API smoke report/);
    assert.match(error.stdout, new RegExp(newBuild.id));
    assert.match(error.stdout, /1 distinct builds?/);
    return true;
  });
});
