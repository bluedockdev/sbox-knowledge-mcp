import { DatabaseSync } from "node:sqlite";
import { toNamespacedPath } from "node:path";
import type { ApiType, TypeIndexEntry } from "../index/schema.js";
import type { Assembly, Snapshot } from "./installed.js";
import { project } from "./projection.js";

export interface SearchCandidate {
  id: string;
  kind: string;
  typeName: string;
  type?: TypeIndexEntry;
  score: number;
}

export interface AttributeMatch { id: string; targetType: string; summary?: string; total: number }

const typesFromRows = (rows: Iterable<{ data: string }>): Iterable<ApiType> => (function* () {
  for (const row of rows) yield JSON.parse(row.data) as ApiType;
})();

export class InstalledStore {
  constructor(private readonly path: string) {}

  private read<T>(task: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(toNamespacedPath(this.path), { readOnly: true });
    try { return task(db); }
    finally { db.close(); }
  }

  assemblies(id: string, integrity = false): Assembly[] {
    return this.read(db => {
      const manifest = db.prepare("SELECT build_id FROM manifest").get();
      if (manifest?.build_id !== id) throw new Error("Installed SQLite snapshot belongs to another build");
      if (integrity && db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error("Installed SQLite snapshot failed its integrity check");
      if (!db.prepare("SELECT 1 FROM types WHERE assembly = 'Sandbox.Engine' LIMIT 1").get()) throw new Error("Installed snapshot has no engine types");
      return db.prepare("SELECT data FROM assemblies ORDER BY name").all().map(row => ({ ...JSON.parse(String(row.data)), Types: [] }) as Assembly);
    });
  }

  *types(fullName?: string, assembly?: string): Iterable<ApiType> {
    const db = new DatabaseSync(toNamespacedPath(this.path), { readOnly: true });
    try {
      const where: string[] = [];
      const bindings: string[] = [];
      if (fullName) { where.push("full_name = ?"); bindings.push(fullName.replace(/^T:/, "")); }
      if (assembly) { where.push("assembly = ?"); bindings.push(assembly); }
      const clause = where.length ? ` WHERE ${where.join(" AND ")}` : "";
      const rows = db.prepare(`SELECT data FROM types${clause} ORDER BY assembly, full_name`).iterate(...bindings);
      yield* typesFromRows(rows as Iterable<{ data: string }>);
    } finally { db.close(); }
  }

  preferredType(fullName: string): ApiType | undefined {
    let preferred: ApiType | undefined;
    for (const type of this.types(fullName)) if (!preferred || type.ExternallyVisible) preferred = type;
    return preferred;
  }

  search(query: string, kind: string | undefined, limit: number): SearchCandidate[] {
    const words = (query.match(/[\p{L}\p{N}_]+/gu) ?? []).slice(0, 20);
    if (!words.length) return [];
    const terms = words.map(word => `"${word}"*`);
    const qualified = kind && kind !== "all" ? kind : null;
    return this.read(db => {
      const prepared = db.prepare(`SELECT ref, kind, owner, displays.data AS display, bm25(symbol_search, 0, 0, 0, 4, 1) AS ranking
        FROM symbol_search JOIN displays ON displays.name = owner
        WHERE symbol_search MATCH ? AND (? IS NULL OR kind = ?)
        ORDER BY (ref = ? COLLATE NOCASE) DESC, (label = ? COLLATE NOCASE) DESC, ranking, ref
        LIMIT ?`);
      let rows = prepared.all(terms.join(" AND "), qualified, qualified, query, query, limit);
      if (rows.length < limit && terms.length > 1) {
        const seen = new Set(rows.map(row => row.ref));
        rows = rows.concat(prepared.all(terms.join(" OR "), qualified, qualified, query, query, limit)
          .filter(row => !seen.has(row.ref))).slice(0, limit);
      }
      return rows.map((row, i) => ({ id: String(row.ref), kind: String(row.kind), typeName: String(row.owner),
        type: JSON.parse(String(row.display)) as TypeIndexEntry, score: 1 / (1 + i) }));
    });
  }

  attributes(name: string): AttributeMatch[] {
    return this.read(db => db.prepare(`SELECT attributes.ref, attributes.owner, displays.summary, count(*) OVER () AS total
      FROM attributes JOIN displays ON displays.name = attributes.owner
      WHERE instr(attributes.normalized, ?) > 0 ORDER BY attributes.ref LIMIT 50`).all(name.toLowerCase()).map(row => ({
      id: String(row.ref), targetType: String(row.owner), summary: typeof row.summary === "string" ? row.summary : undefined,
      total: Number(row.total),
    })));
  }

  usages(fullName: string): string[] {
    return this.read(db => db.prepare("SELECT description FROM usages WHERE target = ? AND owner <> ? ORDER BY owner")
      .all(fullName, fullName).map(row => String(row.description)));
  }

  subtypes(fullName: string): string[] {
    return this.read(db => [...new Set(db.prepare("SELECT full_name FROM types WHERE base = ? ORDER BY full_name")
      .all(fullName).map(row => String(row.full_name)))]);
  }
}

export function writeInstalledStore(path: string, snapshot: Snapshot): void {
  const db = new DatabaseSync(toNamespacedPath(path));
  try {
    db.exec(`BEGIN;
      CREATE TABLE manifest (build_id TEXT NOT NULL);
      CREATE TABLE assemblies (name TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE types (assembly TEXT NOT NULL, full_name TEXT NOT NULL, base TEXT, data TEXT NOT NULL);
      CREATE INDEX by_type ON types (full_name, assembly);
      CREATE INDEX by_base ON types (base);
      CREATE TABLE displays (name TEXT PRIMARY KEY, summary TEXT, data TEXT NOT NULL);
      CREATE VIRTUAL TABLE symbol_search USING fts5(ref UNINDEXED, kind UNINDEXED, owner UNINDEXED, label, terms);
      CREATE TABLE attributes (ref TEXT NOT NULL, owner TEXT NOT NULL, normalized TEXT NOT NULL);
      CREATE TABLE usages (target TEXT NOT NULL, owner TEXT NOT NULL, description TEXT NOT NULL);
      CREATE INDEX by_target ON usages (target);`);
    db.prepare("INSERT INTO manifest VALUES (?)").run(snapshot.build.id);
    const assemblyRow = db.prepare("INSERT INTO assemblies VALUES (?, ?)");
    const typeRow = db.prepare("INSERT INTO types VALUES (?, ?, ?, ?)");
    for (const { Types, ...assembly } of snapshot.assemblies) {
      assemblyRow.run(assembly.Name, JSON.stringify(assembly));
      for (const type of Types) typeRow.run(assembly.Name, type.FullName, type.BaseType ?? null, JSON.stringify(type));
    }

    const { index, types } = project(snapshot);
    const displayRow = db.prepare("INSERT INTO displays VALUES (?, ?, ?)");
    for (const entry of Object.values(index.types)) displayRow.run(entry.FullName, entry.Summary ?? null, JSON.stringify(entry));

    const searchRow = db.prepare("INSERT INTO symbol_search VALUES (?, ?, ?, ?, ?)");
    for (const entry of index.searchIndex) {
      const lastDot = entry.id.lastIndexOf(".");
      const owner = entry.kind === "type" ? entry.id : entry.id.slice(0, lastDot);
      if (index.types[owner]) searchRow.run(entry.id, entry.kind, owner, entry.id.slice(lastDot + 1), entry.tokens.join(" "));
    }
    const attributeRow = db.prepare("INSERT INTO attributes VALUES (?, ?, ?)");
    for (const entry of index.attributeIndex) attributeRow.run(entry.id, entry.targetType, entry.attribute.toLowerCase());

    const usageRow = db.prepare("INSERT INTO usages VALUES (?, ?, ?)");
    const byName = new Map<string, ApiType>();
    for (const type of types) if (!byName.has(type.FullName) || type.ExternallyVisible) byName.set(type.FullName, type);
    for (const type of byName.values()) {
      const usage = (target: string, description: string) => usageRow.run(target, type.FullName, description);
      for (const member of [...type.Methods, ...type.Constructors]) {
        if ("ReturnType" in member && typeof member.ReturnType === "string") usage(member.ReturnType, `- Return type of **${member.FullName}**`);
        for (const parameter of member.Parameters ?? []) usage(parameter.Type, `- Parameter \`${parameter.Name}\` of **${member.FullName}**`);
      }
      for (const property of type.Properties) usage(property.ReturnType, `- Type of property **${property.FullName}**`);
      for (const field of type.Fields) usage(field.FieldType, `- Type of field **${field.FullName}**`);
    }
    db.exec("COMMIT");
  } finally { db.close(); }
}
