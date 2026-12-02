import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ApiType } from "../index/schema.js";
import { publishJson, readJson, runWorker, withStage } from "./cache.js";
import { buildMetadata, cache, digest, discover, dotnet, exec, extractor, hashFile, installationSlot, scan, type Installation, type Scan } from "./engine.js";
import { InstalledStore, writeInstalledStore } from "./installed-store.js";

export interface Build extends ReturnType<typeof buildMetadata> {
  id: string;
  indexedAt: string;
  fingerprints: Record<string, string>;
}

export interface Assembly {
  Name: string;
  Version: string;
  Mvid: string;
  References: string[];
  Resources: string[];
  SandboxAssemblyRules?: string[];
  Types: ApiType[];
}

export interface Snapshot { build: Build; assemblies: Assembly[]; store?: InstalledStore }
interface Pointer { id: string; stamp: string }
interface BuildRecord extends Build { format?: number; payload?: string }

const slots = join(cache, "installed");
const slotPath = (slot: string) => join(slots, slot);
const currentPath = (slot: string) => join(slotPath(slot), "current.json");
const buildsPath = (slot: string) => join(slotPath(slot), "builds");
const buildPath = (slot: string, id: string) => join(buildsPath(slot), id);
const digestPattern = /^[a-f0-9]{64}$/;
const payloadFormat = 2;
const offlinePollMs = Number(process.env.SBOX_KNOWLEDGE_POLL_MS) || 15_000;
const pollMs = Math.max(100, offlinePollMs);

function selectedInstallation(): Installation {
  const found = discover();
  if (!found.selected) throw new Error(found.warnings.join("; ") || "No selected s&box installation. Set SBOX_ENGINE_PATH or choose a configured installation alias.");
  return found.selected;
}

const selectedScan = () => scan(selectedInstallation());

function sameScan(expected: Scan): void {
  const latest = selectedScan();
  if (latest.slot !== expected.slot || latest.stamp !== expected.stamp) throw new Error("The selected installation changed during refresh. Retrying on the next check.");
}

async function readPointer(slot: string): Promise<Pointer | undefined> {
  try {
    const pointer = await readJson<Pointer>(currentPath(slot));
    return pointer && digestPattern.test(pointer.id) && digestPattern.test(pointer.stamp) ? pointer : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
}

function validateAssemblies(assemblies: Assembly[] | undefined): asserts assemblies is Assembly[] {
  if (!Array.isArray(assemblies) || !assemblies.every(a => a && typeof a.Name === "string" && Array.isArray(a.Types)) ||
    !assemblies.some(a => a.Name === "Sandbox.Engine" && a.Mvid && a.Types.length > 0)) {
    throw new Error("Snapshot has no valid Sandbox.Engine metadata");
  }
}

export async function writeInstalled(slot: string, stamp: string, force: boolean): Promise<void> {
  const engine = selectedScan();
  if (engine.slot !== slot || engine.stamp !== stamp) throw new Error("The selected installation changed before extraction");
  const current = await readPointer(slot);
  if (!force && current?.stamp === stamp && await trySnapshot(slot, current.id, true)) return;
  const fingerprints = Object.fromEntries(await Promise.all(engine.files.map(async path => [basename(path), await hashFile(path)] as const)));
  const metadata = buildMetadata(engine.installation);
  const id = digest(JSON.stringify([metadata, fingerprints]));
  const target = buildPath(slot, id);
  if (!await trySnapshot(slot, id, true, force)) {
    await withStage(slotPath(slot), async stage => {
      const legacy = await trySnapshot(slot, id);
      let assemblies = legacy?.assemblies;
      if (!assemblies || legacy?.store) {
        if (!existsSync(extractor)) throw new Error("Installed metadata extractor missing. Run npm run build:metadata.");
        const request = join(stage, "input.json");
        const extracted = join(stage, "assemblies.json");
        await writeFile(request, JSON.stringify(engine.inputs));
        await exec(dotnet, [extractor, request, extracted], { timeout: 180_000, windowsHide: true });
        assemblies = await readJson<Assembly[]>(extracted);
      }
      validateAssemblies(assemblies);
      const payload = `api.${randomUUID()}.sqlite`;
      const database = join(stage, payload);
      const build: BuildRecord = { ...metadata, id, indexedAt: new Date().toISOString(), fingerprints, format: payloadFormat, payload };
      writeInstalledStore(database, { build, assemblies });
      new InstalledStore(database).assemblies(id, true);
      sameScan(engine);
      await mkdir(target, { recursive: true });
      await rename(database, join(target, payload));
      // Readers already holding the old descriptor can finish opening its payload.
      await publishJson(join(target, "build.json"), build);
    });
  }
  sameScan(engine);
  await publishJson(currentPath(slot), { id, stamp } satisfies Pointer);
}

async function loadSnapshot(slot: string, id: string, requireCurrentFormat = false, integrity = false): Promise<Snapshot> {
  const dir = buildPath(slot, id);
  const build = await readJson<BuildRecord>(join(dir, "build.json"));
  if (build?.id === id && build.format === payloadFormat && build.payload && /^api\.[a-f0-9-]{36}\.sqlite$/.test(build.payload)) {
    const store = new InstalledStore(join(dir, build.payload));
    return { build, store, assemblies: store.assemblies(id, integrity) };
  }
  if (!build || build.id !== id || requireCurrentFormat || (build.format !== undefined && build.format !== 1) ||
    (build.payload !== undefined && !/^assemblies\.[a-f0-9-]{36}\.json$/.test(build.payload))) {
    throw new Error("Missing or unsupported installed snapshot descriptor");
  }
  const assemblies = await readJson<Assembly[]>(join(dir, build.payload ?? "assemblies.json"));
  validateAssemblies(assemblies);
  return { build, assemblies };
}

async function trySnapshot(slot: string, id: string, requireCurrentFormat = false, integrity = false): Promise<Snapshot | undefined> {
  try { return await loadSnapshot(slot, id, requireCurrentFormat, integrity); }
  catch { return; }
}

export function* snapshotTypes(snapshot: Snapshot, fullName?: string, assembly?: string): Iterable<ApiType> {
  if (snapshot.store) {
    yield* snapshot.store.types(fullName, assembly);
    return;
  }
  for (const entry of snapshot.assemblies) {
    if (assembly && entry.Name !== assembly) continue;
    for (const type of entry.Types) if (!fullName || type.FullName === fullName || type.DocId === fullName) yield type;
  }
}

let selected: Scan | undefined;
let installation: Installation | undefined;
let active: { slot: string; stamp: string; snapshot: Snapshot } | undefined;
let pending: Promise<void> | undefined;
let lastCheck = 0;
let checked = false;
let refreshError: string | undefined;
let failedStamp: string | undefined;
let retryAt = 0;
let publicationPending = false;
let onBuildChange: (() => void) | undefined;

async function adopt(slot: string, pointer: Pointer, force = false): Promise<void> {
  const previous = active?.snapshot.build.id;
  const snapshot = !force && active?.slot === slot && active.snapshot.build.id === pointer.id ? active.snapshot : await loadSnapshot(slot, pointer.id);
  active = { slot, stamp: pointer.stamp, snapshot };
  if (previous && previous !== pointer.id) onBuildChange?.();
}

async function useLastValid(slot: string, pointer?: Pointer): Promise<void> {
  if (active?.slot === slot) return;
  if (pointer) {
    try { await adopt(slot, pointer); return; }
    catch { /* A published descriptor may have been damaged outside the writer. */ }
  }
  for (const build of await retainedBuilds(slot)) {
    if (build.id === pointer?.id) continue;
    const snapshot = await trySnapshot(slot, build.id);
    if (snapshot) {
      active = { slot, stamp: "", snapshot };
      return;
    }
  }
}

async function check(force: boolean): Promise<void> {
  selected = undefined;
  installation = undefined;
  try {
    installation = selectedInstallation();
    let engine: Scan;
    try { engine = scan(installation); }
    catch (error) {
      const slot = installationSlot(installation);
      await useLastValid(slot, await readPointer(slot));
      throw error;
    }
    selected = engine;
    if (!force && active?.slot === engine.slot && active.stamp === engine.stamp && active.snapshot.store) {
      refreshError = undefined;
      return;
    }
    const pointer = await readPointer(engine.slot);
    if (pointer && (active?.slot !== engine.slot || active.stamp !== pointer.stamp)) {
      // When the scan is current, let the worker migrate a legacy payload without reading it into the client process.
      let descriptor: BuildRecord | undefined;
      try { descriptor = await readJson<BuildRecord>(join(buildPath(engine.slot, pointer.id), "build.json")); }
      catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      if (descriptor?.format === payloadFormat || pointer.stamp !== engine.stamp) {
        try { await adopt(engine.slot, pointer); }
        catch { await useLastValid(engine.slot, pointer); }
      }
    } else if (!pointer) {
      await useLastValid(engine.slot);
    }
    if (!force && active?.slot === engine.slot && active.stamp === engine.stamp && active.snapshot.store) {
      refreshError = undefined;
      return;
    }
    if (!force && failedStamp === engine.stamp && Date.now() < retryAt) return;
    publicationPending = true;
    try {
      await runWorker(`installed-${engine.slot}`, ["installed", engine.slot, engine.stamp, String(force)]);
      const next = await readPointer(engine.slot);
      if (!next || next.stamp !== engine.stamp) throw new Error("Refresh did not publish the expected installation stamp");
      await adopt(engine.slot, next, true);
    } finally {
      publicationPending = false;
    }
    refreshError = undefined;
  } catch (error) {
    const slot = selected?.slot;
    if (slot) await readPointer(slot).then(pointer => useLastValid(slot, pointer)).catch(() => undefined);
    refreshError = error instanceof Error ? error.message : String(error);
    failedStamp = selected?.stamp;
    retryAt = Date.now() + 60_000;
  } finally {
    checked = true;
    lastCheck = Date.now();
  }
}

export function refreshInstalled(force = false): Promise<void> {
  if (pending) return force ? pending.then(() => refreshInstalled(true)) : pending;
  if (!force && Date.now() - lastCheck < pollMs) return Promise.resolve();
  pending = check(force).finally(() => { pending = undefined; });
  return pending;
}

export function startInstalled(onChange: () => void): void {
  onBuildChange = onChange;
  void refreshInstalled();
  setInterval(() => { void refreshInstalled(); }, pollMs).unref();
}

export async function prepareInstalled(): Promise<void> {
  const update = refreshInstalled();
  if (!active) await update;
}

export async function snapshotForInstallation(installation: Installation): Promise<Snapshot> {
  const expected = scan(installation);
  let pointer = await readPointer(expected.slot);
  let snapshot = pointer?.stamp === expected.stamp ? await trySnapshot(expected.slot, pointer.id, true) : undefined;
  if (!snapshot) {
    await runWorker(`installed-${expected.slot}`, ["installed", expected.slot, expected.stamp, "false"], { SBOX_ENGINE_PATH: installation.path });
    pointer = await readPointer(expected.slot);
    if (pointer?.stamp === expected.stamp) snapshot = await loadSnapshot(expected.slot, pointer.id, true);
  }
  const latest = discover().installations.find(item => installationSlot(item) === expected.slot);
  if (!snapshot || !latest || scan(latest).stamp !== expected.stamp) throw new Error("The installation changed during the smoke check. Retry this build.");
  return snapshot;
}

export function installedStatus() {
  const current = checked && !refreshError && !publicationPending && !!selected && !!active && active.slot === selected.slot && active.stamp === selected.stamp;
  return { current, state: refreshError ? (active ? "stale" : "unavailable") : publicationPending ? "refreshing" :
    current ? "current" : checked ? (active ? "stale" : "unavailable") : "checking", lastCheckedAt: lastCheck ? new Date(lastCheck).toISOString() : undefined,
    selected: installation, indexedBuild: active?.snapshot.build, lastError: refreshError };
}

export function currentSnapshot(): Snapshot | undefined { return active?.snapshot; }

export function describeBuild(build: Build): string {
  const label = [build.version, build.branch, build.steamBuildId && `Steam ${build.steamBuildId}`].filter(Boolean).join(" · ");
  return `${label ? `${label} · ` : ""}${build.id.slice(0, 12)}`;
}

export function installedProvenance(): string {
  const status = installedStatus();
  if (!active) return `API provenance: unmatched online schema. Installed index ${status.state}${refreshError ? ` (${refreshError})` : ""}.`;
  return `API provenance: ${status.current ? "confirmed installed metadata" : "last indexed metadata (stale or refreshing)"} · ${describeBuild(active.snapshot.build)}${refreshError ? ` · ${refreshError}` : ""}.`;
}

async function retainedBuilds(slot: string): Promise<Build[]> {
  const ids = await readdir(buildsPath(slot)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const builds: Build[] = [];
  for (const id of ids.filter(id => digestPattern.test(id))) {
    try {
      const build = await readJson<BuildRecord>(join(buildPath(slot, id), "build.json"));
      if (build?.id === id && typeof build.indexedAt === "string") builds.push(build);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return builds.sort((a, b) => b.indexedAt.localeCompare(a.indexedAt));
}

export async function catalog(): Promise<{ slot: string; build: Build }[]> {
  const dirs = await readdir(slots, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const builds: { slot: string; build: Build }[] = [];
  for (const dir of dirs.filter(d => d.isDirectory() && digestPattern.test(d.name))) {
    for (const build of await retainedBuilds(dir.name)) builds.push({ slot: dir.name, build });
  }
  return builds.sort((a, b) => b.build.indexedAt.localeCompare(a.build.indexedAt));
}

export async function lookupBuild(id?: string): Promise<Snapshot> {
  if (!id) {
    if (active) return active.snapshot;
    throw new Error(refreshError || "No installed API snapshot is ready");
  }
  if (!/^[a-f0-9]{8,64}$/i.test(id)) throw new Error("Use a build digest or an unambiguous prefix of at least eight hex characters");
  const builds = (await catalog()).filter(entry => entry.build.id.startsWith(id.toLowerCase()));
  const match = builds[0];
  if (!match || builds.some(entry => entry.build.id !== match.build.id)) throw new Error("No unique indexed build matches that digest");
  if (active?.snapshot.build.id === match.build.id) return active.snapshot;
  return loadSnapshot(match.slot, match.build.id);
}
