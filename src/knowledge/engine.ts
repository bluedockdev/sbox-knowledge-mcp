import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const root = fileURLToPath(new URL("../../", import.meta.url));
export const cache = resolve(root, process.env.SBOX_KNOWLEDGE_CACHE || ".knowledge-cache", "v1");
export const dotnet = process.env.SBOX_KNOWLEDGE_DOTNET || "dotnet";
export const extractor = join(root, "pipeline/InstalledApi/bin/Release/net10.0/InstalledApi.dll");
export const exec = promisify(execFile);

interface Configuration {
  installation?: string;
  installations?: Record<string, string>;
  steamLibraries?: string[];
  assemblyNames?: string[];
  schemaUrl?: string;
  accessEvidence?: string;
}

export function configuration(): Configuration {
  const path = resolve(root, process.env.SBOX_KNOWLEDGE_CONFIG || "knowledge.local.json");
  if (!existsSync(path) && !process.env.SBOX_KNOWLEDGE_CONFIG) return {};
  return JSON.parse(readFileSync(path, "utf8")) as Configuration;
}

export interface Installation {
  path: string;
  aliases: string[];
  discovery: string;
  steam?: { appId: string; buildId?: string; branch?: string; requestedBranch?: string; stateFlags?: string };
  version?: string;
  sourceCommitHint?: string;
  releaseJob?: string;
  buildFlavor?: string;
}

export interface Input { Dll: string; Xml?: string }
export interface Scan { installation: Installation; slot: string; stamp: string; inputs: Input[]; files: string[] }

export const digest = (input: string) => createHash("sha256").update(input).digest("hex");

// Steam library and app manifest files use Valve KeyValues, including nested UserConfig.
type Vdf = { [key: string]: string | Vdf };
function vdf(path: string): Vdf {
  if (!existsSync(path)) return {};
  const tokens = readFileSync(path, "utf8").match(/"(?:[^"\\]|\\.)*"|[{}]|\/\/[^\r\n]*/g)?.filter(t => !t.startsWith("//")) ?? [];
  let offset = 0;
  function object(nested: boolean): Vdf {
    const result: Vdf = Object.create(null);
    while (offset < tokens.length) {
      const key = tokens[offset++];
      if (key === "}" && nested) return result;
      const value = tokens[offset++];
      if (!key.startsWith('"') || !value || value === "}") throw new Error(`Invalid Steam metadata: ${basename(path)}`);
      result[unquote(key).toLowerCase()] = value === "{" ? object(true) : unquote(value);
    }
    if (nested) throw new Error(`Incomplete Steam metadata: ${basename(path)}`);
    return result;
  }
  return object(false);
}

function unquote(token: string): string { return token.slice(1, -1).replace(/\\([\\"])/g, "$1"); }
const record = (value: string | Vdf | undefined): Vdf => typeof value === "object" ? value : {};
const str = (value: string | Vdf | undefined): string | undefined => typeof value === "string" ? value : undefined;
const matches = (a: string, b: string) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
const canonical = (path: string) => realpathSync(resolve(root, path));

const registryValues = new Map<string, string | undefined>();
function windowsUserValue(key: string, name: string): string | undefined {
  if (process.platform !== "win32") return;
  const id = `${key}/${name}`;
  if (!registryValues.has(id)) {
    let parsed: string | undefined;
    try {
      const result = execFileSync("reg.exe", ["query", key, "/v", name], {
        encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1200, windowsHide: true,
      });
      parsed = result.split(/\r?\n/).find(line => line.trim().startsWith(`${name} `))?.trim().split(/\s+REG_\w+\s+/)[1];
    } catch { /* Steam manifests and explicit engine configuration also work without the registry. */ }
    registryValues.set(id, parsed);
  }
  return registryValues.get(id);
}

function steamMetadata(engine: string): Installation["steam"] {
  const library = dirname(dirname(engine));
  if (!matches(basename(library), "steamapps") || !matches(basename(dirname(engine)), "common")) return;
  const appId = "590830";
  const state = record(vdf(join(library, `appmanifest_${appId}.acf`)).appstate);
  const folder = str(state.installdir);
  if (str(state.appid) !== appId || !folder || !matches(basename(engine), folder)) return;
  const requestedBranch = str(record(state.userconfig).betakey);
  const branch = str(record(state.mountedconfig).betakey) ?? requestedBranch ?? "public";
  return { appId, buildId: str(state.buildid), stateFlags: str(state.stateflags),
    branch, requestedBranch: requestedBranch !== branch ? requestedBranch : undefined };
}

export function discover(): { selected?: Installation; installations: Installation[]; warnings: string[] } {
  const config = configuration();
  const installations: Installation[] = [];
  const warnings: string[] = [];
  function add(path: string | undefined, discovery: string, alias?: string, required = false) {
    if (!path) return;
    try {
      const engine = canonical(path);
      if (!existsSync(join(engine, "bin/managed/Sandbox.Engine.dll")) && !existsSync(join(engine, ".version"))) {
        throw new Error("Neither Sandbox.Engine.dll nor .version is present");
      }
      const existing = installations.find(i => matches(i.path, engine));
      if (existing) {
        if (alias) existing.aliases.push(alias);
        return existing;
      }
      const versionFile = join(engine, ".version");
      const [version, job, flavor] = existsSync(versionFile) ? readFileSync(versionFile, "utf8").trim().split(/\r?\n/) : [];
      let steam: Installation["steam"];
      try { steam = steamMetadata(engine); } catch (err) { warnings.push(String(err)); }
      const installation = { path: engine, aliases: alias ? [alias] : [], discovery, steam, version,
        sourceCommitHint: version?.match(/-([a-f0-9]{7,40})$/i)?.[1], releaseJob: job, buildFlavor: flavor };
      installations.push(installation);
      return installation;
    } catch (error) {
      if (required) warnings.push(`${discovery}: ${String(error)}`);
    }
  }

  for (const [alias, path] of Object.entries(config.installations ?? {})) add(path, "configured", alias, true);
  const explicit = process.env.SBOX_ENGINE_PATH || config.installation;
  const preferred = explicit && (installations.find(i => i.aliases.includes(explicit)) ?? add(explicit, "explicit selection", undefined, true));
  const active = add(process.env.FACEPUNCH_ENGINE || windowsUserValue("HKCU\\Environment", "FACEPUNCH_ENGINE"), "FACEPUNCH_ENGINE", undefined, true);
  const steamRoots = [process.env.STEAM_PATH, windowsUserValue("HKCU\\Software\\Valve\\Steam", "SteamPath"),
    process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"]!, "Steam"),
    process.env.HOME && join(process.env.HOME, ".steam/steam"), process.env.HOME && join(process.env.HOME, ".local/share/Steam"),
    process.env.HOME && join(process.env.HOME, "Library/Application Support/Steam"), ...(config.steamLibraries ?? [])];
  const libraries = new Set<string>();
  for (const path of steamRoots) {
    if (!path) continue;
    const steamapps = matches(basename(path), "steamapps") ? path : join(path, "steamapps");
    libraries.add(steamapps);
    try {
      for (const [key, value] of Object.entries(record(vdf(join(steamapps, "libraryfolders.vdf")).libraryfolders))) {
        if (!/^\d+$/.test(key)) continue;
        const library = str(value) ?? str(record(value).path);
        if (library) libraries.add(join(library, "steamapps"));
      }
    } catch (error) { warnings.push(String(error)); }
  }
  let firstSteam: Installation | undefined;
  for (const library of libraries) {
    try {
      const state = record(vdf(join(library, "appmanifest_590830.acf")).appstate);
      const folder = str(state.installdir);
      if (str(state.appid) === "590830" && folder && basename(folder) === folder && !isAbsolute(folder)) {
        const found = add(join(library, "common", folder), "Steam manifest");
        firstSteam ??= found;
      }
    } catch (error) { warnings.push(String(error)); }
  }
  return { selected: explicit ? preferred || undefined : active ?? firstSteam ?? (installations.length === 1 ? installations[0] : undefined), installations, warnings };
}

export function scan(installation: Installation): Scan {
  const managed = join(installation.path, "bin/managed");
  const extra = new Set(configuration().assemblyNames ?? []);
  const inputs = readdirSync(managed).filter(name => /^Sandbox\..*\.dll$/i.test(name) || name === "Facepunch.ActionGraphs.dll" || extra.has(name))
    .sort().map(name => {
      const Dll = join(managed, name);
      const xml = Dll.replace(/\.dll$/i, ".xml");
      return { Dll, Xml: existsSync(xml) ? xml : undefined };
    });
  if (!inputs.some(input => basename(input.Dll) === "Sandbox.Engine.dll")) throw new Error("Engine assembly disappeared during discovery");
  const files = inputs.flatMap(input => input.Xml ? [input.Dll, input.Xml] : [input.Dll]);
  const identity = buildMetadata(installation);
  const inventory = files.map(file => {
    const s = statSync(file, { bigint: true });
    return [basename(file), String(s.size), String(s.mtimeNs), String(s.ctimeNs), String(s.ino)];
  });
  return { installation, inputs, files, slot: installationSlot(installation), stamp: digest(JSON.stringify([identity, inventory])) };
}

export function installationSlot(installation: Installation): string {
  return digest(process.platform === "win32" ? installation.path.toLowerCase() : installation.path);
}

export function buildMetadata(installation: Installation) {
  return { version: installation.version, sourceCommitHint: installation.sourceCommitHint, releaseJob: installation.releaseJob,
    buildFlavor: installation.buildFlavor, steamBuildId: installation.steam?.buildId, branch: installation.steam?.branch };
}

export async function hashFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export async function editorStatus(installation?: Installation): Promise<unknown> {
  if (!installation) return { status: "unknown", reason: "No selected installation" };
  const cli = join(installation.path, "bin/managed", process.platform === "win32" ? "sbox-cli.exe" : "sbox-cli");
  if (!existsSync(cli)) return { status: "unknown", reason: "Installed sbox-cli unavailable" };
  try {
    const { stdout } = await exec(cli, ["--list"], { timeout: 4000, windowsHide: true });
    const instances: unknown = JSON.parse(stdout);
    if (!Array.isArray(instances)) throw new Error("Unexpected instance list");
    if (instances.length === 0) return { status: "none reported", loadedBuild: "unknown" };
    const live = await Promise.all(instances.slice(0, 8).map(async instance => {
      const fields = lowerKeys(instance);
      const pid = fields.pid ?? fields.processid;
      if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return { loadedBuild: "unknown" };
      try {
        const { stdout } = await exec(cli, ["--connect", String(pid), "--call", "instance_status", "--request-timeout", "2"],
          { timeout: 4000, windowsHide: true });
        const report = lowerKeys(JSON.parse(stdout));
        const loaded = report.engineversion ?? report.version;
        const loadedBuild = typeof loaded === "string" ? loaded : "unknown";
        return { pid, kind: report.kind ?? fields.kind, loadedBuild, versionMatchesInstallLabel:
          loadedBuild !== "unknown" && installation.version ? loadedBuild === installation.version : undefined };
      } catch { return { pid, kind: fields.kind, loadedBuild: "unknown" }; }
    }));
    return { status: "instances reported", count: instances.length, instances: live, evidence: "sbox-cli instance_status labels. Installed fingerprints remain independent." };
  } catch {
    return { status: "unknown", reason: "sbox-cli instance discovery failed" };
  }
}

function lowerKeys(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object") return {};
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key.toLowerCase().replace(/_/g, ""), item]));
}
