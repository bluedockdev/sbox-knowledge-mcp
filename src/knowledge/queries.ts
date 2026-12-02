import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ApiConstructor, ApiField, ApiMethod, ApiProperty, ApiType } from "../index/schema.js";
import { configuration, discover, editorStatus, root } from "./engine.js";
import { catalog, currentSnapshot, describeBuild, installedProvenance, installedStatus, lookupBuild, prepareInstalled, refreshInstalled, type Snapshot } from "./installed.js";
import { managedSource, onlineStatus, refreshOnline } from "./online.js";

type Member = ApiConstructor | ApiField | ApiMethod | ApiProperty;
type Symbol = ApiType | Member;
type Evidence = { buildId: string; compilerSha256: string;
  symbols: Record<string, { outcome: "allowed" | "denied"; evidence: string }> };

function evidenceFor(snapshot: Snapshot): Evidence | undefined {
  const path = configuration().accessEvidence;
  if (!path) return;
  const evidence = JSON.parse(readFileSync(resolve(root, path), "utf8")) as Evidence;
  if (evidence.buildId === snapshot.build.id && evidence.compilerSha256 &&
    evidence.compilerSha256 === snapshot.build.fingerprints["Sandbox.Compiling.dll"]) return evidence;
}

function available(snapshot: Snapshot, type: ApiType, symbol: Symbol, evidence?: Evidence) {
  const visibility = symbol.Accessibility ?? "unknown";
  const exposed = type.ExternallyVisible && ["public", "protected", "protected internal"].includes(visibility);
  const editorOnly = type.Assembly === "Sandbox.Tools";
  const assertion = symbol.DocId ? evidence?.symbols[`${type.Assembly}/${symbol.DocId}`] : undefined;
  const assemblyRule = snapshot.assemblies.find(assembly => assembly.Name === "Sandbox.Compiling")?.SandboxAssemblyRules?.includes(type.Assembly ?? "");
  const sandbox = !exposed ? "unavailable by visibility" : editorOnly ? "unavailable in gameplay" :
    assertion?.outcome === "allowed" ? "sandbox-accessible (recorded compiler evidence)" :
    assertion?.outcome === "denied" ? "denied (recorded compiler evidence)" : "unverified by sandbox compiler policy";
  return { classification: !exposed ? "internal implementation" : editorOnly ? "editor-only API" : "installed API metadata",
    visibility, editor: editorOnly && exposed ? "editor reference assembly" : exposed ? "public/protected metadata" : "visibility restrictions apply",
    runtime: editorOnly ? "editor reference required" : exposed ? "present in installed managed metadata" : "visibility restrictions apply",
    sandbox, evidence: assertion?.evidence ?? (editorOnly ? "Installed Sandbox.Tools assembly" : assemblyRule ?
      "The installed Sandbox.Compiling assembly contains an assembly-wide BaseAccess entry. Exact usage still depends on compiler checks, referenced types, and context." :
      "No build-specific compiler result recorded for this exact symbol") };
}

const families = ["Constructors", "Methods", "Properties", "Fields", "Events"] as const;
const members = (type: ApiType): Member[] => families.flatMap(family => (type[family] ?? []) as Member[]);

function shape(member: Member) {
  return {
    id: member.DocId, name: member.Name, visibility: member.Accessibility, obsolete: member.Obsolete,
    ...("ReturnType" in member ? { returnType: member.ReturnType } : {}),
    ...("FieldType" in member ? { fieldType: member.FieldType, constant: member.Constant } : {}),
    ...("Parameters" in member ? { parameters: member.Parameters } : {}),
    ...("Accessors" in member && member.Accessors ? { accessors: Object.fromEntries(Object.entries(member.Accessors).map(([name, method]) =>
      [name, { id: method.DocId, visibility: method.Accessibility, obsolete: method.Obsolete, attributes: method.Attributes }])) } : {}),
    genericParameters: member.GenericParameters, static: member.IsStatic,
  };
}

function metadata(type: ApiType) {
  return { id: type.DocId, name: type.FullName, namespace: type.Namespace, baseType: type.BaseType, interfaces: type.Interfaces,
    visibility: type.Accessibility, obsolete: type.Obsolete, genericParameters: type.GenericParameters };
}

function findType(snapshot: Snapshot, name: string, assembly?: string): ApiType | undefined {
  const candidates = snapshot.assemblies.filter(a => !assembly || a.Name === assembly).flatMap(a =>
    a.Types.filter(t => t.FullName === name || t.DocId === name));
  if (candidates.length > 1) throw new Error(`Type is ambiguous. Specify an assembly: ${candidates.map(t => t.Assembly).join(", ")}`);
  return candidates[0];
}

function describe(snapshot: Snapshot, explicitlyRequested: boolean): string {
  return !explicitlyRequested ? installedProvenance() : `Indexed build: ${describeBuild(snapshot.build)} · ${snapshot.build.id}`;
}

export async function knowledgeStatus(includeBuilds: boolean): Promise<string> {
  void refreshInstalled();
  const [editor, installations, builds] = await Promise.all([
    editorStatus(installedStatus().selected),
    Promise.resolve().then(() => discover()).catch((error: Error) => ({ warnings: [error.message] })),
    includeBuilds ? catalog() : [],
  ]);
  const installed = installedStatus();
  const build = installed.indexedBuild;
  return JSON.stringify({ installed: { ...installed, indexedBuild: build && { ...brief(build),
    fingerprintCount: Object.keys(build.fingerprints).length, sandboxCompilerSha256: build.fingerprints["Sandbox.Compiling.dll"] } },
    editor, installations, online: onlineStatus(build), indexedBuilds: [...new Map(builds.map(({ build }) => [build.id, brief(build)])).values()] }, null, 2);
}

function brief({ id, version, steamBuildId, branch, sourceCommitHint, indexedAt }: Snapshot["build"]) {
  return { id, version, steamBuildId, branch, sourceCommitHint, indexedAt };
}

export async function refreshKnowledge(scope: "installed" | "online" | "all", wait: boolean): Promise<string> {
  const tasks = [];
  if (scope === "installed" || scope === "all") tasks.push(refreshInstalled(true));
  if (scope === "online" || scope === "all") tasks.push(refreshOnline(true));
  if (wait) await Promise.all(tasks);
  return knowledgeStatus(false);
}

export async function lookupApi(args: { fullName: string; member?: string; assembly?: string; build?: string; offset?: number; limit?: number }, contextOnly = false): Promise<string> {
  if (!args.build) await prepareInstalled();
  const snapshot = await lookupBuild(args.build);
  const type = findType(snapshot, args.fullName, args.assembly);
  const header = describe(snapshot, !!args.build);
  if (!type) return `${header}\nType ${args.fullName} was not found in the indexed assemblies.`;
  const evidence = evidenceFor(snapshot);
  const offset = args.offset ?? 0;
  const limit = args.limit ?? 25;
  const matching = args.member ? members(type).filter(m => m.Name === args.member || m.DocId === args.member) : [];
  const result = {
    assembly: type.Assembly, assemblyMvid: snapshot.assemblies.find(a => a.Name === type.Assembly)?.Mvid,
    type: metadata(type), availability: available(snapshot, type, type, evidence),
    ...(contextOnly || args.member ? {} : { attributes: type.Attributes, documentation: type.Documentation }),
    ...(args.member ? { matchedMembers: matching.length, members: matching.slice(offset, offset + limit).map(member => ({
      ...shape(member), availability: available(snapshot, type, member, evidence), ...(contextOnly ? {} : member),
    })) } : contextOnly ? {} : { totalMembers: members(type).length, members: members(type).slice(offset, offset + limit).map(shape) }),
  };
  return `${header}\n${JSON.stringify(result, null, 2)}`;
}

export async function sourceLookup(args: { path?: string; fullName?: string; member?: string; assembly?: string; source?: string; build?: string; startLine?: number; limit?: number }): Promise<string> {
  if (!args.build) await prepareInstalled();
  const snapshot = args.build ? await lookupBuild(args.build) : currentSnapshot();
  const build = snapshot?.build;
  let { path, startLine } = args;
  if (!path) {
    if (!args.fullName || !snapshot) throw new Error("Supply a source path or an installed type name");
    if (args.source && args.source !== "sbox-public") throw new Error("Installed source locations are for the engine repository");
    const type = findType(snapshot, args.fullName, args.assembly);
    if (!type) throw new Error("Type does not exist in that indexed build");
    const symbols = args.member ? members(type).filter(m => m.DocId === args.member || m.Name === args.member) : [type];
    const attributes = symbols.flatMap(symbol => "Attributes" in symbol ? symbol.Attributes ?? [] : []);
    const locations = attributes.flatMap(attribute => {
      if (attribute.FullName !== "Sandbox.Internal.SourceLocationAttribute") return [];
      const [file, line] = attribute.ConstructorArguments ?? [];
      return typeof file === "string" && typeof line === "number" ? [{ path: `engine/${type.Assembly}/${file.replace(/\\/g, "/")}`, line }] : [];
    });
    const unique = [...new Map(locations.map(location => [`${location.path}:${location.line}`, location])).values()];
    if (!unique.length) return `${describe(snapshot, !!args.build)}\nThis symbol has no installed source-location attribute. Supply a known repository path.`;
    const available = onlineStatus(build).sources.find(source => source.name === "sbox-public")?.correspondence === "installed source revision available";
    if (unique.length > 1 || !available) return `${describe(snapshot, !!args.build)}\nInstalled source locations${available ? "" : " · public source revision unmatched or unavailable"}\n${unique.map(location => `${location.path}:${location.line}`).join("\n")}`;
    path = unique[0].path;
    startLine ??= unique[0].line;
  }
  const result = await managedSource(path, build, args.source, startLine, args.limit);
  return `${build ? `Compared with ${describeBuild(build)}${!args.build && !installedStatus().current ? " (last indexed)" : ""}.\n` : ""}${result}`;
}

interface DiffEntry { id: string; obsolete: boolean; signature: string }
function comparison(snapshot: Snapshot, fullName: string | undefined, includeInternal: boolean): Map<string, DiffEntry> {
  const entries = new Map<string, DiffEntry>();
  for (const assembly of snapshot.assemblies) {
    for (const type of assembly.Types) {
      if ((fullName && type.FullName !== fullName) || (!includeInternal && !type.ExternallyVisible)) continue;
      const key = (symbol: Symbol) => `${assembly.Name}/${symbol.DocId}`;
      entries.set(key(type), { id: key(type), obsolete: !!type.Obsolete, signature: JSON.stringify(metadata(type)) });
      for (const member of members(type)) {
        if (!includeInternal && !["public", "protected", "protected internal"].includes(member.Accessibility ?? "")) continue;
        const id = key(member);
        entries.set(id, { id, obsolete: !!member.Obsolete, signature: JSON.stringify(shape(member)) });
      }
    }
  }
  return entries;
}

export async function diffApi(args: { from: string; to: string; fullName?: string; includeInternal?: boolean; limit?: number }): Promise<string> {
  const [from, to] = await Promise.all([lookupBuild(args.from), lookupBuild(args.to)]);
  const before = comparison(from, args.fullName, !!args.includeInternal);
  const after = comparison(to, args.fullName, !!args.includeInternal);
  const added = [...after.values()].filter(e => !before.has(e.id));
  const removed = [...before.values()].filter(e => !after.has(e.id));
  const changed = [...after.values()].filter(e => before.has(e.id) && before.get(e.id)!.signature !== e.signature);
  const obsolete = changed.filter(e => e.obsolete && !before.get(e.id)?.obsolete);
  const revived = changed.filter(e => !e.obsolete && before.get(e.id)?.obsolete);
  const limit = args.limit ?? 30;
  const list = (entries: DiffEntry[]) => ({ total: entries.length, ids: entries.slice(0, limit).map(e => e.id) });
  return JSON.stringify({ from: brief(from.build), to: brief(to.build), added: list(added), removed: list(removed),
    changed: list(changed), newlyObsolete: list(obsolete), noLongerObsolete: list(revived) }, null, 2);
}
