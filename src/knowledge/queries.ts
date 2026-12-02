import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ApiConstructor, ApiField, ApiMethod, ApiProperty, ApiType, Attribute, GenericParameter } from "../index/schema.js";
import { configuration, digest, discover, editorStatus, root } from "./engine.js";
import { catalog, currentSnapshot, describeBuild, installedProvenance, installedStatus, lookupBuild, prepareInstalled, refreshInstalled, snapshotTypes, type Snapshot } from "./installed.js";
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
  const candidates = [...snapshotTypes(snapshot, name, assembly)];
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

interface ApiLookup { fullName: string; member?: string; assembly?: string; build?: string; offset?: number; limit?: number; publicOnly?: boolean }

export async function lookupApiResult(args: ApiLookup, contextOnly = false) {
  if (!args.build) await prepareInstalled();
  const snapshot = await lookupBuild(args.build);
  const type = findType(snapshot, args.fullName, args.assembly);
  const header = describe(snapshot, !!args.build);
  if (!type) return { provenance: header, message: `Type ${args.fullName} was not found in the indexed assemblies.` };
  const evidence = evidenceFor(snapshot);
  const offset = args.offset ?? 0;
  const limit = args.limit ?? 25;
  const matching = args.member ? members(type).filter(m => m.Name === args.member || m.DocId === args.member) : [];
  const visibleMembers = args.member || contextOnly ? [] : members(type).filter(item => !args.publicOnly ||
    ["public", "protected", "protected internal"].includes(item.Accessibility ?? ""));
  const result = {
    assembly: type.Assembly, assemblyMvid: snapshot.assemblies.find(a => a.Name === type.Assembly)?.Mvid,
    type: { ...metadata(type), kind: type.IsInterface ? "interface" : type.IsEnum ? "enum" : type.IsValueType ? "struct" : "class",
      static: type.IsStatic, abstract: type.IsAbstract, sealed: type.IsSealed }, availability: available(snapshot, type, type, evidence),
    ...(contextOnly || args.member ? {} : { attributes: type.Attributes, documentation: type.Documentation }),
    ...(args.member ? { matchedMembers: matching.length, members: matching.slice(offset, offset + limit).map(member => ({
      ...shape(member), availability: available(snapshot, type, member, evidence), ...(contextOnly ? {} : member),
    })) } : contextOnly ? {} : { totalMembers: visibleMembers.length, members: visibleMembers.slice(offset, offset + limit).map(shape) }),
  };
  return { provenance: header, ...result };
}

export async function lookupApi(args: ApiLookup, contextOnly = false): Promise<string> {
  const { provenance, ...result } = await lookupApiResult(args, contextOnly);
  return `${provenance}\n${"message" in result ? result.message : JSON.stringify(result, null, 2)}`;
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

function attributeFacts(attributes?: Attribute[]): string[] {
  return (attributes ?? []).filter(a => a.FullName !== "Sandbox.Internal.SourceLocationAttribute")
    .map(a => JSON.stringify([a.FullName, a.Blob ?? [a.ConstructorArguments, a.NamedArguments]]))
    .sort();
}

function genericFacts(parameters?: GenericParameter[]) {
  return (parameters ?? []).map(parameter => ({ ...parameter, Constraints: [...parameter.Constraints].sort(),
    Attributes: attributeFacts(parameter.Attributes) }));
}

function typeFacts(type: ApiType) {
  return { ...metadata(type), interfaces: [...(type.Interfaces ?? [])].sort(),
    kind: type.IsInterface ? "interface" : type.IsEnum ? "enum" : type.IsValueType ? "struct" : "class",
    abstract: !!type.IsAbstract, sealed: !!type.IsSealed, static: !!type.IsStatic,
    metadataFlags: type.MetadataFlags, externallyVisible: type.ExternallyVisible,
    genericParameters: genericFacts(type.GenericParameters), attributes: attributeFacts(type.Attributes) };
}

function memberFacts(member: Member) {
  const { accessors, ...signature } = shape(member);
  return { ...signature, metadataFlags: member.MetadataFlags, attributes: attributeFacts(member.Attributes),
    genericParameters: genericFacts(member.GenericParameters),
    ...("FieldType" in member && member.MetadataFlags !== undefined ? {
      readonly: !!(member.MetadataFlags & 0x20), literal: !!(member.MetadataFlags & 0x40),
    } : {}),
    ...("IsVirtual" in member ? { virtual: member.IsVirtual, override: member.IsOverride } : {}),
    ...("IsExtension" in member ? { extension: member.IsExtension } : {}),
    ...("CallingConvention" in member ? { callingConvention: member.CallingConvention } : {}),
    ...("RequiredParameterCount" in member ? { requiredParameterCount: member.RequiredParameterCount } : {}),
    ...("ReturnAttributes" in member ? { returnAttributes: attributeFacts(member.ReturnAttributes) } : {}),
    ...("Parameters" in member && member.Parameters ? { parameters: member.Parameters.map(parameter => ({ ...parameter,
      Attributes: attributeFacts(parameter.Attributes) })) } : {}),
    ...(accessors && "Accessors" in member && member.Accessors ? { accessors: Object.fromEntries(Object.entries(member.Accessors).sort(([a], [b]) => a.localeCompare(b))
      .map(([name, method]) => [name, { id: method.DocId, visibility: method.Accessibility, obsolete: method.Obsolete,
        metadataFlags: method.MetadataFlags, attributes: attributeFacts(method.Attributes),
        returnAttributes: attributeFacts(method.ReturnAttributes), callingConvention: method.CallingConvention }])) } : {}),
  };
}

export function smokeSignature(snapshot: Snapshot, fullName: string, member?: string, assembly?: string) {
  const type = findType(snapshot, fullName, assembly);
  const declarations = new Map<string, DiffEntry>();
  if (!type) return { result: { status: "type-missing" as const }, declarations };
  const typeDeclaration = typeFacts(type);
  addDeclaration(declarations, type, type.Assembly, typeDeclaration);
  const selected = members(type).filter(item => member ? item.DocId === member || item.Name === member :
    ["public", "protected", "protected internal"].includes(item.Accessibility ?? ""));
  if (member && !selected.length) return { result: { status: "member-missing" as const, assembly: type.Assembly }, declarations };
  const facts = selected.map(item => {
    const details = memberFacts(item);
    addDeclaration(declarations, item, type.Assembly, details);
    return [item.DocId, details] as const;
  }).sort(([a], [b]) => (a ?? "").localeCompare(b ?? ""));
  const evidence = evidenceFor(snapshot);
  const result = { status: "present" as const, assembly: type.Assembly, signature: digest(JSON.stringify([typeDeclaration, facts])),
    availability: available(snapshot, type, type, evidence),
    ...(member ? { overloads: selected.slice(0, 30).map(item => ({ id: item.DocId, availability: available(snapshot, type, item, evidence) })),
      totalOverloads: selected.length } : { publicMembers: selected.length }) };
  return { result, declarations };
}

interface DiffEntry { id: string; obsolete: boolean; signature: Record<string, unknown> }

function addDeclaration(entries: Map<string, DiffEntry>, symbol: Symbol, assembly: string | undefined, facts: Record<string, unknown>): void {
  const id = `${assembly}/${symbol.DocId}`;
  entries.set(id, { id, obsolete: !!symbol.Obsolete, signature: facts });
}

function comparison(snapshot: Snapshot, fullName: string | undefined, includeInternal: boolean): Map<string, DiffEntry> {
  const entries = new Map<string, DiffEntry>();
  for (const assembly of snapshot.assemblies) {
    for (const type of snapshotTypes(snapshot, fullName, assembly.Name)) {
      if ((fullName && type.FullName !== fullName) || (!includeInternal && !type.ExternallyVisible)) continue;
      addDeclaration(entries, type, assembly.Name, typeFacts(type));
      for (const member of members(type)) {
        if (!includeInternal && !["public", "protected", "protected internal"].includes(member.Accessibility ?? "")) continue;
        addDeclaration(entries, member, assembly.Name, memberFacts(member));
      }
    }
  }
  return entries;
}

export function compareDeclarations(before: ReadonlyMap<string, DiffEntry>, after: ReadonlyMap<string, DiffEntry>, limit = 30) {
  const added = [...after.values()].filter(e => !before.has(e.id));
  const removed = [...before.values()].filter(e => !after.has(e.id));
  const changed = [...after.values()].flatMap(entry => {
    const previous = before.get(entry.id);
    if (!previous) return [];
    const keys = new Set([...Object.keys(previous.signature), ...Object.keys(entry.signature)]);
    const fields = [...keys].filter(key => JSON.stringify(previous.signature[key]) !== JSON.stringify(entry.signature[key]));
    return fields.length ? [{ ...entry, fields }] : [];
  });
  const obsolete = changed.filter(e => e.obsolete && !before.get(e.id)?.obsolete);
  const revived = changed.filter(e => !e.obsolete && before.get(e.id)?.obsolete);
  const list = (entries: DiffEntry[]) => ({ total: entries.length, ids: entries.slice(0, limit).map(e => e.id) });
  return { added: list(added), removed: list(removed),
    changed: { ...list(changed), details: changed.slice(0, limit).map(({ id, fields }) => ({ id, fields })) },
    newlyObsolete: list(obsolete), noLongerObsolete: list(revived) };
}

export async function diffApiResult(args: { from: string; to: string; fullName?: string; includeInternal?: boolean; limit?: number }) {
  const [from, to] = await Promise.all([lookupBuild(args.from), lookupBuild(args.to)]);
  return { from: brief(from.build), to: brief(to.build),
    ...compareDeclarations(comparison(from, args.fullName, !!args.includeInternal), comparison(to, args.fullName, !!args.includeInternal), args.limit) };
}

export async function diffApi(args: Parameters<typeof diffApiResult>[0]): Promise<string> {
  return JSON.stringify(await diffApiResult(args), null, 2);
}
