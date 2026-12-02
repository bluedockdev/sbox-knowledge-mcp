import type { ApiIndex, ApiType } from "../index/schema.js";
import type { Snapshot } from "./installed.js";

let previous: Snapshot | undefined;
let projected: { types: ApiType[]; index: ApiIndex } | undefined;

export function project(snapshot: Snapshot): { types: ApiType[]; index: ApiIndex } {
  if (snapshot === previous && projected) return projected;
  const types = snapshot.assemblies.flatMap(assembly => assembly.Types);
  const index: ApiIndex = { version: "1.0.0", builtAt: snapshot.build.indexedAt, sourceUrl: "installed:managed-metadata",
    types: Object.create(null), searchIndex: [], attributeIndex: [], typeCount: 0, memberCount: 0 };
  const tokens = (text: string) => text.toLowerCase().split(/[^a-z0-9_]+/).filter(word => word.length > 1);
  const seen = new Set<string>();
  for (const type of types) {
    if (!type.ExternallyVisible || index.types[type.FullName]) continue;
    const id = type.FullName;
    index.types[id] = { FullName: id, Name: type.Name, Namespace: type.Namespace, BaseType: type.BaseType,
      Summary: type.Documentation?.Summary, IsClass: type.IsClass, IsInterface: type.IsInterface, IsEnum: type.IsEnum,
      IsStruct: type.IsValueType && !type.IsEnum, Assembly: type.Assembly, DocId: type.DocId };
    index.typeCount++;
    index.searchIndex.push({ id, kind: "type", tokens: tokens(`${id} ${type.Documentation?.Summary ?? ""}`) });
    if (type.BaseType) index.attributeIndex.push({ id, attribute: type.BaseType, targetType: id });
    for (const attr of type.Attributes ?? []) index.attributeIndex.push({ id, attribute: attr.FullName, targetType: id });
    const groups = { method: type.Methods, property: type.Properties, field: type.Fields, constructor: type.Constructors } as const;
    for (const [kind, members] of Object.entries(groups) as [keyof typeof groups, (typeof groups)[keyof typeof groups]][]) {
      for (const member of members) {
        if (!member.IsPublic && !("IsProtected" in member && member.IsProtected)) continue;
        const memberId = kind === "constructor" ? `${id}.ctor` : member.FullName;
        if (!seen.has(memberId)) {
          index.searchIndex.push({ id: memberId, kind, tokens: tokens(memberId) });
          seen.add(memberId);
        }
        if ("Attributes" in member) {
          for (const attribute of member.Attributes ?? []) index.attributeIndex.push({ id: memberId, attribute: attribute.FullName, targetType: id });
        }
        index.memberCount++;
      }
    }
  }
  previous = snapshot;
  projected = { types, index };
  return projected;
}
