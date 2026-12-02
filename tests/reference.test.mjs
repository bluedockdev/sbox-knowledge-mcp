import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { writeInstalledStore } from "../dist-candidate/knowledge/installed-store.js";

const before = "a".repeat(64);
const after = "b".repeat(64);
const symbol = "Sandbox.ReferenceFixture";
const overload = `M:${symbol}.Apply(System.Int32)`;

async function fixture(path, id, sealed) {
  await mkdir(path, { recursive: true });
  const build = { id, version: sealed ? "Fixture staging" : "Fixture release", indexedAt: "2026-12-02T22:00:00Z", fingerprints: {} };
  const api = { FullName: symbol, Name: "ReferenceFixture", Namespace: "Sandbox", DocId: `T:${symbol}`, Assembly: "Sandbox.Engine",
    Accessibility: "public", ExternallyVisible: true, IsPublic: true, IsClass: true, IsSealed: sealed,
    Methods: [{ Name: "Apply", FullName: `${symbol}.Apply`, DocId: overload, Accessibility: "public", IsPublic: true, IsStatic: false,
      ReturnType: "System.Void", Parameters: [{ Type: "System.Int32", Name: "force" }], Documentation: { Summary: "Applies the fixture force." } }],
    Constructors: [], Fields: [], Properties: [], Documentation: { Summary: "Reference browser fixture." } };
  const assemblies = [{ Name: "Sandbox.Engine", Mvid: "fixture-MVID", Types: [api] }];
  if (sealed) {
    const payload = "api.00000000-0000-0000-0000-000000000001.sqlite";
    writeInstalledStore(join(path, payload), { build, assemblies });
    await writeFile(join(path, "build.json"), JSON.stringify({ ...build, format: 2, payload }));
  } else {
    await writeFile(join(path, "build.json"), JSON.stringify(build));
    await writeFile(join(path, "assemblies.json"), JSON.stringify(assemblies));
  }
}

test("the local reference serves deep links, exact overloads, and mixed-format build diffs", { timeout: 30_000 }, async t => {
  const parent = resolve(".knowledge-cache");
  await mkdir(parent, { recursive: true });
  const cache = await mkdtemp(join(parent, "reference-test-"));
  t.after(async () => { if (cache.startsWith(parent + sep)) await rm(cache, { recursive: true, force: true }); });
  const builds = join(cache, "v1", "installed", "c".repeat(64), "builds");
  await fixture(join(builds, before), before, false);
  await fixture(join(builds, after), after, true);
  const child = spawn(process.execPath, [resolve("dist-candidate/reference-server.js")], {
    env: { ...process.env, SBOX_KNOWLEDGE_CACHE: cache, SBOX_ENGINE_PATH: join(cache, "uninstalled"), SBOX_KNOWLEDGE_REFERENCE_PORT: "0" },
    windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  const stopped = once(child, "exit");
  t.after(async () => { child.kill(); await stopped; });
  const url = await new Promise((resolve, reject) => {
    let output = "";
    child.once("error", reject);
    child.once("exit", code => reject(new Error(`Reference failed with code ${code}: ${output}`)));
    child.stderr.on("data", chunk => { output += chunk.toString(); });
    child.stdout.on("data", chunk => {
      output += chunk.toString();
      const endpoint = output.match(/listening at (http:\/\/127\.0\.0\.1:\d+\/)/)?.[1];
      if (endpoint) resolve(endpoint);
    });
  });
  const get = async (route, params) => {
    const response = await fetch(`${url}api/${route}?${new URLSearchParams(params)}`);
    assert.equal(response.status, 200);
    return response.json();
  };
  const response = await fetch(url);
  assert.match(response.headers.get("Content-Security-Policy"), /script-src 'self'/);
  assert.match(await response.text(), /s&amp;box API Reference/);
  assert.equal((await fetch(`${url}api/builds`, { method: "POST" })).status, 405);
  assert.deepEqual((await get("builds", {})).builds.map(build => build.id).sort(), [before, after]);
  assert.equal((await get("search", { build: after, q: "ReferenceFixture" })).types[0].FullName, symbol);
  for (const build of [before, after]) {
    const exact = await get("type", { build, name: symbol, member: overload });
    assert.equal(exact.matchedMembers, 1);
    assert.equal(exact.members[0].id, overload);
    assert.match(exact.provenance, new RegExp(build));
  }
  const diff = await get("diff", { from: before, to: after, name: symbol });
  assert.ok(diff.changed.details.find(entry => entry.id === `Sandbox.Engine/T:${symbol}`).fields.includes("sealed"));
  const report = await fetch(`${url}api/diff?${new URLSearchParams({ from: before, to: after, name: symbol, format: "markdown" })}`);
  assert.equal(report.status, 200);
  assert.match(report.headers.get("Content-Disposition"), /sbox-api-diff\.md/);
  const reportText = await report.text();
  assert.match(reportText, new RegExp(before));
  assert.match(reportText, new RegExp(after));
  assert.match(reportText, /sealed/);

  if (process.env.SBOX_KNOWLEDGE_TEST_BROWSER === "1") {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`${url}?${new URLSearchParams({ build: after, type: symbol })}`);
      await page.getByRole("heading", { name: symbol }).waitFor();
      await page.getByRole("link", { name: /Apply/ }).click();
      await page.getByRole("heading", { name: "Overloads (1)" }).waitFor();
      await page.getByText("Applies the fixture force.", { exact: true }).waitFor();
      assert.equal(new URL(page.url()).searchParams.get("member"), overload);
      await page.getByRole("link", { name: "Compare builds" }).click();
      await page.getByRole("heading", { name: "Changed declarations (1)" }).waitFor();
      await page.getByRole("heading", { name: /Base · Fixture release/ }).waitFor();
      await page.getByRole("heading", { name: /Compare · Fixture staging/ }).waitFor();
      const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Download diff report" }).click()]);
      assert.equal(download.suggestedFilename(), "sbox-api-diff.md");
      assert.equal(await readFile(await download.path(), "utf8"), reportText);
      await page.setViewportSize({ width: 390, height: 844 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  }
});
