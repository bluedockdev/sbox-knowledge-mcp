import { existsSync } from "node:fs";
import { mkdir, readdir, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ApiType } from "../index/schema.js";
import { publishJson, readJson, runWorker, withStage } from "./cache.js";
import { buildMetadata, cache, digest, discover, dotnet, exec, extractor, hashFile, installationSlot, scan, type Installation, type Scan } from "./engine.js";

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

export interface Snapshot { build: Build; assemblies: Assembly[] }
interface Pointer { id: string; stamp: string }

const slots = join(cache, "installed");
const slotPath = (slot: string) => join(slots, slot);
const currentPath = (slot: string) => join(slotPath(slot), "current.json");
const buildsPath = (slot: string) => join(slotPath(slot), "builds");
const buildPath = (slot: string, id: string) => join(buildsPath(slot), id);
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

export async function writeInstalled(slot: string, stamp: string, force: boolean): Promise<void> {
  const engine = selectedScan();
  if (engine.slot !== slot || engine.stamp !== stamp) throw new Error("The selected installation changed before extraction");
  const current = await readJson<Pointer>(currentPath(slot));
  if (!force && current?.stamp === stamp && existsSync(join(buildPath(slot, current.id), "assemblies.json"))) return;
  const fingerprints = Object.fromEntries(await Promise.all(engine.files.map(async path => [basename(path), await hashFile(path)] as const)));
  const metadata = buildMetadata(engine.installation);
  const id = digest(JSON.stringify([metadata, fingerprints]));
  const target = buildPath(slot, id);
  if (!existsSync(join(target, "assemblies.json"))) {
    await mkdir(buildsPath(slot), { recursive: true });
    await withStage(slotPath(slot), async stage => {
      const request = join(stage, "input.json");
      await writeFile(request, JSON.stringify(engine.inputs));
      const payload = join(stage, "payload");
      await mkdir(payload);
      const extracted = join(payload, "assemblies.json");
      await exec(dotnet, [extractor, request, extracted], { timeout: 180_000, windowsHide: true });
      const assemblies = await readJson<Assembly[]>(extracted);
      if (!assemblies?.some(a => a.Name === "Sandbox.Engine" && a.Mvid && a.Types.length > 0)) {
        throw new Error("Extraction produced no valid Sandbox.Engine metadata");
      }
      const build: Build = { ...metadata, id, indexedAt: new Date().toISOString(), fingerprints };
      await writeFile(join(payload, "build.json"), JSON.stringify(build));
      sameScan(engine);
      await rename(payload, target);
    });
  }
  sameScan(engine);
  await publishJson(currentPath(slot), { id, stamp } satisfies Pointer);
}

async function loadSnapshot(slot: string, id: string): Promise<Snapshot> {
  const dir = buildPath(slot, id);
  const [build, assemblies] = await Promise.all([readJson<Build>(join(dir, "build.json")), readJson<Assembly[]>(join(dir, "assemblies.json"))]);
  if (!build || build.id !== id || !assemblies?.length) throw new Error("Invalid installed snapshot");
  return { build, assemblies };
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

async function adopt(slot: string, pointer: Pointer): Promise<void> {
  const previous = active?.snapshot.build.id;
  const snapshot = active?.slot === slot && active.snapshot.build.id === pointer.id ? active.snapshot : await loadSnapshot(slot, pointer.id);
  active = { slot, stamp: pointer.stamp, snapshot };
  if (previous && previous !== pointer.id) onBuildChange?.();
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
      const previous = await readJson<Pointer>(currentPath(slot));
      if (previous && (active?.slot !== slot || active?.stamp !== previous.stamp)) await adopt(slot, previous);
      throw error;
    }
    selected = engine;
    if (!force && active?.slot === engine.slot && active.stamp === engine.stamp) {
      refreshError = undefined;
      return;
    }
    const pointer = await readJson<Pointer>(currentPath(engine.slot));
    if (pointer && (active?.slot !== engine.slot || active.stamp !== pointer.stamp)) await adopt(engine.slot, pointer);
    if (!force && active?.slot === engine.slot && active.stamp === engine.stamp) {
      refreshError = undefined;
      return;
    }
    if (!force && failedStamp === engine.stamp && Date.now() < retryAt) return;
    if (!existsSync(extractor)) throw new Error("Installed metadata extractor missing. Run npm run build:metadata.");
    publicationPending = true;
    try {
      await runWorker(`installed-${engine.slot}`, ["installed", engine.slot, engine.stamp, String(force)]);
      const next = await readJson<Pointer>(currentPath(engine.slot));
      if (!next || next.stamp !== engine.stamp) throw new Error("Refresh did not publish the expected installation stamp");
      if (active?.stamp !== next.stamp || active.slot !== engine.slot) await adopt(engine.slot, next);
    } finally {
      publicationPending = false;
    }
    refreshError = undefined;
  } catch (error) {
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

export async function catalog(): Promise<{ slot: string; build: Build }[]> {
  const dirs = await readdir(slots, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const builds: { slot: string; build: Build }[] = [];
  for (const dir of dirs.filter(d => d.isDirectory())) {
    const ids = await readdir(buildsPath(dir.name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const id of ids.filter(id => /^[a-f0-9]{64}$/.test(id))) {
      const build = await readJson<Build>(join(buildPath(dir.name, id), "build.json"));
      if (build?.id === id) builds.push({ slot: dir.name, build });
    }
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
