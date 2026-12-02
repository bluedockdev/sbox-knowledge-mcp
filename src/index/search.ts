import lunr from "lunr";
import type { ApiIndex, TypeIndexEntry } from "./schema.js";
import { loadIndex } from "./loader.js";
import { currentSnapshot, type Snapshot } from "../knowledge/installed.js";
import type { SearchCandidate } from "../knowledge/installed-store.js";
import { project } from "../knowledge/projection.js";
import { idleModel } from "./idle-model.js";

let lexicon: { index: ApiIndex; lunr: lunr.Index; kinds: Map<string, string> } | undefined;

function legacySearch(query: string, kind?: string, build?: Snapshot): SearchCandidate[] {
  const index = build ? project(build).index : loadIndex();
  const describe = (ref: string, score: number, match: string): SearchCandidate => {
    const typeName = match === "type" ? ref : ref.slice(0, ref.lastIndexOf("."));
    return { id: ref, kind: match, typeName, type: index.types[typeName], score };
  };
  if (!lexicon || lexicon.index !== index) {
    const builder = new lunr.Builder();
    builder.ref("id");
    builder.field("name");
    builder.field("fullName");
    builder.field("summary");
    const kinds = new Map<string, string>();
    for (const entry of index.searchIndex) {
      if (kinds.has(entry.id)) continue;
      kinds.set(entry.id, entry.kind);
      const { type } = describe(entry.id, 0, entry.kind);
      builder.add({ id: entry.id, name: entry.id.slice(entry.id.lastIndexOf(".") + 1), fullName: entry.id, summary: type?.Summary ?? "" });
    }
    lexicon = { index, lunr: builder.build(), kinds };
  }

  let found: lunr.Index.Result[];
  try { found = lexicon.lunr.search(query); }
  catch { found = lexicon.lunr.search(query.replace(/[^\w\s.]/g, " ")); }
  const results = new Map<string, SearchCandidate>();
  for (const { ref, score } of found) {
    const match = lexicon.kinds.get(ref);
    if (match && (!kind || kind === "all" || kind === match)) results.set(ref, describe(ref, score, match));
  }
  if (results.size < 20 && (!kind || kind === "all" || kind === "type")) {
    const terms = query.toLowerCase().split(/[^a-z0-9_]+/).filter(term => term.length > 1);
    for (const entry of index.searchIndex) {
      if (entry.kind !== "type" || results.has(entry.id)) continue;
      const lower = entry.id.toLowerCase();
      const score = terms.reduce((sum, term) => sum + (lower.includes(term) ? 2 : 0) + entry.tokens.filter(token => token.includes(term)).length / 2, 0);
      if (score > 0) results.set(entry.id, describe(entry.id, score * 0.4, entry.kind));
    }
  }
  return [...results.values()];
}

interface SemanticPipeline {
  (input: string, options: { pooling: "mean"; normalize: true }): Promise<{ data: ArrayLike<number> }>;
  dispose(): Promise<void>;
}

const useModel = idleModel(async () => {
  const { pipeline } = await import("@huggingface/transformers");
  try {
    return await pipeline("feature-extraction", "sentence-transformers/all-MiniLM-L6-v2") as SemanticPipeline;
  } catch {
    return await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2") as SemanticPipeline;
  }
}, 5 * 60_000);

function similarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

async function rerank(query: string, candidates: SearchCandidate[]): Promise<SearchCandidate[]> {
  try {
    return await useModel(async model => {
      const options = { pooling: "mean", normalize: true } as const;
      const { data: vector } = await model(query, options);
      if (!vector.length) return candidates;
      const head = [];
      for (const candidate of candidates.slice(0, 50)) {
        const text = [candidate.id.split(".").at(-1), candidate.type?.Namespace, candidate.type?.Summary].filter(Boolean).join(" ");
        let semantic = 0;
        try { semantic = similarity(vector, (await model(text, options)).data); }
        catch { /* Keep a keyword score if this candidate cannot be embedded. */ }
        head.push({ ...candidate, score: candidate.score * 0.3 + semantic * 0.7 });
      }
      console.error(`Semantic search reranked ${head.length} candidates`);
      return head.sort((a, b) => b.score - a.score).concat(candidates.slice(50));
    });
  } catch (error) {
    console.error(`Semantic search unavailable, using keyword results: ${(error as Error).message}`);
    return candidates;
  }
}

export async function search(query: string, options?: { kind?: string; limit?: number; semantic?: boolean }, build = currentSnapshot()) {
  const limit = options?.limit ?? 20;
  const kind = options?.kind;
  const candidates = build?.store?.search(query, kind, Math.max(60, limit * 3)) ?? legacySearch(query, kind, build);
  const matches = options?.semantic !== false && process.env.SBOX_KNOWLEDGE_OFFLINE !== "1" && candidates.length ? await rerank(query, candidates) : candidates;
  const types: TypeIndexEntry[] = [];
  const members = [];
  for (const match of matches) {
    if (match.kind === "type") {
      if (match.type && types.length < limit) types.push(match.type);
    } else if (members.length < limit * 2) {
      members.push({ id: match.id, kind: match.kind, score: match.score, typeName: match.typeName, summary: match.type?.Summary });
    }
  }
  return { types, members };
}
