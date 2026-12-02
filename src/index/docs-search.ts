import lunr from "lunr";
import { existsSync, readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import type { DocsIndex, DocEntry } from "./schema.js";
import { onlineDocsPaths } from "../knowledge/online.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

let cachedDocs: DocsIndex | null = null;
let lunrIdx: lunr.Index | null = null;
let docByPath = new Map<string, DocEntry>();
let cacheKey = "";

function docsPath(): string {
  return resolve(__dirname, "../../index", "docs.json");
}

function loadDocs(): DocsIndex {
  const paths = [docsPath(), ...onlineDocsPaths()].filter(existsSync);
  const key = paths.join("\0");
  if (cachedDocs && key === cacheKey) return cachedDocs;
  if (!paths.length) {
    throw new Error(
      `Documentation index unavailable. Run refresh_knowledge or 'npm run build-docs' after cloning sbox-docs.`
    );
  }
  const indexes = paths.map(path => JSON.parse(readFileSync(path, "utf-8")) as DocsIndex);
  const sources = new Map(indexes.flatMap(index => index.sources.map(source => [source.name, source] as const)));
  const replaced = new Set(indexes.slice(paths[0] === docsPath() ? 1 : 0).flatMap(index => index.sources.map(source => source.name)));
  const docs = indexes.flatMap((index, i) => i === 0 && paths[0] === docsPath() ? index.docs.filter(doc => !replaced.has(doc.source)) : index.docs);
  cachedDocs = { version: indexes[0].version, builtAt: indexes.at(-1)!.builtAt, sources: [...sources.values()], docs,
    docCount: docs.length, sectionCount: docs.reduce((total, doc) => total + doc.sections.length, 0) };
  docByPath = new Map(docs.map(d => [d.path, d]));
  cacheKey = key;
  lunrIdx = null;
  return cachedDocs;
}

function buildLunr(): lunr.Index {
  const docs = loadDocs();
  if (lunrIdx) return lunrIdx;

  const builder = new lunr.Builder();
  builder.ref("id");
  builder.field("title", { boost: 3 });
  builder.field("category", { boost: 2 });
  builder.field("heading");
  builder.field("content");

  for (const doc of docs.docs) {
    for (let i = 0; i < doc.sections.length; i++) {
      const section = doc.sections[i];
      const id = `${doc.id}::${i}`;
      builder.add({
        id,
        title: doc.title,
        category: doc.category,
        heading: section.heading,
        content: section.content,
      });
    }
  }

  lunrIdx = builder.build();
  console.error(
    `docs lunr index: ${docs.docCount} docs, ${docs.sectionCount} sections`
  );
  return lunrIdx;
}

export interface DocsSearchHit {
  docId: string;
  title: string;
  category: string;
  source: string;
  path: string;
  heading: string;
  score: number;
  excerpt: string;
}

export function searchDocs(
  query: string,
  options?: { category?: string; source?: string; limit?: number }
): DocsSearchHit[] {
  const docs = loadDocs();
  const idx = buildLunr();
  const category = options?.category;
  const source = options?.source;
  const limit = options?.limit ?? 10;

  let results: lunr.Index.Result[];
  try {
    results = idx.search(query);
  } catch {
    return [];
  }

  const hits: DocsSearchHit[] = [];
  const seenSections = new Set<string>();

  for (const r of results) {
    const [docId, sectionIdxStr] = r.ref.split("::");
    const sectionIdx = parseInt(sectionIdxStr, 10);

    const doc = docs.docs.find((d) => d.id === docId);
    if (!doc) continue;
    if (category && doc.category !== category) continue;
    if (source && doc.source !== source) continue;

    const section = doc.sections[sectionIdx];
    if (!section) continue;
    if (seenSections.has(r.ref)) continue;
    seenSections.add(r.ref);

    // Build a compact excerpt
    const content = section.content.replace(/\s+/g, " ").trim();
    const excerpt = content.length > 300 ? content.slice(0, 300) + "…" : content;

    hits.push({
      docId: doc.id,
      title: doc.title,
      category: doc.category,
      source: doc.source,
      path: doc.path,
      heading: section.heading,
      score: r.score,
      excerpt,
    });

    if (hits.length >= limit) break;
  }

  return hits;
}

export function getDoc(path: string): DocEntry | undefined {
  const docs = loadDocs();
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  return (
    docByPath.get(normalized) ??
    docs.docs.find((d) => d.id === normalized) ??
    docs.docs.find((d) => d.id === `${normalized}.md`) ??
    // Fallback: match by bare path regardless of source prefix (e.g. "networking/rpc-messages")
    docs.docs.find((d) => d.id.endsWith(`/${normalized}`) || d.id.endsWith(`/${normalized}.md`))
  );
}

export function docsIndexInfo(): string {
  const docs = loadDocs();
  const bySource = new Map<string, number>();
  for (const d of docs.docs) {
    bySource.set(d.source, (bySource.get(d.source) ?? 0) + 1);
  }
  const parts = [...bySource.entries()].map(([s, n]) => `${s}: ${n}`);
  return `${docs.docCount} docs, ${docs.sectionCount} sections (${parts.join(", ")})`;
}
