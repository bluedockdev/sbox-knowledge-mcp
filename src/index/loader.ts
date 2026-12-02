import { readFileSync, existsSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import type { ApiIndex, ApiType, TypeIndexEntry } from "./schema.js";
import { currentSnapshot, snapshotTypes } from "../knowledge/installed.js";
import { project } from "../knowledge/projection.js";
import { onlineApiPath } from "../knowledge/online.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const INDEX_DIR = resolve(__dirname, "../../index");

let cachedIndex: ApiIndex | null = null;
let cachedTypes: ApiType[] | null = null;
let cachedTypeDetails: Map<string, ApiType> | null = null;
let cachedOnlineDir: string | undefined;
let typeSource: ApiType[] | undefined;

function onlineDir(): string {
  const dir = onlineApiPath() ?? INDEX_DIR;
  if (cachedOnlineDir !== dir) {
    cachedOnlineDir = dir;
    cachedIndex = cachedTypes = null;
  }
  return dir;
}

export function loadIndex(): ApiIndex {
  const snapshot = currentSnapshot();
  if (snapshot && !snapshot.store) return project(snapshot).index;
  const dir = onlineDir();
  if (cachedIndex) return cachedIndex;
  const path = resolve(dir, "index.json");
  if (!existsSync(path)) {
    throw new Error(
      `Index not found at ${path}. Run the pipeline first: ` +
      `npm run pipeline`
    );
  }
  cachedIndex = JSON.parse(readFileSync(path, "utf-8")) as ApiIndex;
  return cachedIndex;
}

export function loadTypes(): ApiType[] {
  const snapshot = currentSnapshot();
  if (snapshot) return snapshot.store ? [...snapshotTypes(snapshot)] : project(snapshot).types;
  const dir = onlineDir();
  if (cachedTypes) return cachedTypes;
  const path = resolve(dir, "types.json");
  if (!existsSync(path)) {
    throw new Error(
      `Types not found at ${path}. Run the pipeline first.`
    );
  }
  cachedTypes = JSON.parse(readFileSync(path, "utf-8")) as ApiType[];
  return cachedTypes;
}

export function getTypeDetails(): Map<string, ApiType> {
  const types = loadTypes();
  if (cachedTypeDetails && typeSource === types) return cachedTypeDetails;
  cachedTypeDetails = new Map();
  for (const t of types) {
    if (!cachedTypeDetails.has(t.FullName) || t.ExternallyVisible) cachedTypeDetails.set(t.FullName, t);
  }
  typeSource = types;
  return cachedTypeDetails;
}

export function searchTypes(query: string, index: ApiIndex): TypeIndexEntry[] {
  const tokens = tokenize(query);
  const matches = new Map<string, number>();

  for (const entry of index.searchIndex) {
    if (entry.kind !== "type") continue;
    let score = 0;
    for (const qt of tokens) {
      for (const et of entry.tokens) {
        if (et.startsWith(qt)) score++;
        else if (et.includes(qt)) score += 0.5;
      }
    }
    if (score > 0) {
      matches.set(entry.id, (matches.get(entry.id) ?? 0) + score);
    }
  }

  return [...matches.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([id]) => index.types[id])
    .filter(Boolean);
}

export function searchMembers(
  query: string,
  index: ApiIndex,
  kind?: "method" | "property" | "field" | "constructor"
): { id: string; kind: string; score: number; typeName: string }[] {
  const tokens = tokenize(query);
  const matches = new Map<string, { kind: string; score: number }>();

  for (const entry of index.searchIndex) {
    if (kind && entry.kind !== kind) continue;
    if (entry.kind === "type") continue;
    let score = 0;
    for (const qt of tokens) {
      for (const et of entry.tokens) {
        if (et.startsWith(qt)) score++;
        else if (et.includes(qt)) score += 0.5;
      }
    }
    if (score > 0) {
      matches.set(entry.id, {
        kind: entry.kind,
        score: (matches.get(entry.id)?.score ?? 0) + score,
      });
    }
  }

  return [...matches.entries()]
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, 30)
    .map(([id, v]) => ({
      id,
      kind: v.kind,
      score: v.score,
      typeName: id.substring(0, id.lastIndexOf(".")),
    }));
}

export function findByAttribute(
  attributeName: string,
  index: ApiIndex
): { id: string; targetType: string }[] {
  const lower = attributeName.toLowerCase();
  return index.attributeIndex
    .filter((e) => e.attribute.toLowerCase().includes(lower))
    .map((e) => ({ id: e.id, targetType: e.targetType }));
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}
