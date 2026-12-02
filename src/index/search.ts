import lunr from "lunr";
import type { ApiIndex, TypeIndexEntry } from "./schema.js";
import { loadIndex } from "./loader.js";

let lunrIdx: lunr.Index | null = null;
let indexedApi: ApiIndex | undefined;
let embedder: any = null;

function buildLunrIndex(index: ApiIndex): lunr.Index {
  const builder = new lunr.Builder();
  builder.ref("id");
  builder.field("name");
  builder.field("fullName");
  builder.field("summary");

  for (const entry of index.searchIndex) {
    const typeInfo =
      index.types[entry.id] ??
      index.types[entry.id.substring(0, entry.id.lastIndexOf("."))];
    builder.add({
      id: entry.id,
      name: entry.id.substring(entry.id.lastIndexOf(".") + 1),
      fullName: entry.id,
      summary: typeInfo?.Summary ?? "",
    });
  }

  return builder.build();
}

async function getEmbedder(): Promise<any> {
  if (!embedder) {
    try {
      const { pipeline, env } = await import("@huggingface/transformers");
      env.allowRemoteModels = process.env.SBOX_KNOWLEDGE_OFFLINE !== "1";
      console.error("Downloading/loading embedding model (first use ~80MB)...");
      // Try HuggingFace model name first, fall back to Xenova namespace
      embedder = await pipeline(
        "feature-extraction",
        "sentence-transformers/all-MiniLM-L6-v2"
      );
      console.error("Embedding model loaded successfully");
    } catch (err: any) {
      console.error(`HF model failed: ${err.message}, trying Xenova namespace...`);
      try {
        const { pipeline } = await import("@huggingface/transformers");
        embedder = await pipeline(
          "feature-extraction",
          "Xenova/all-MiniLM-L6-v2"
        );
        console.error("Embedding model loaded (Xenova fallback)");
      } catch (err2: any) {
        console.error(`Both models failed: ${err2.message}`);
        embedder = null;
        throw err2;
      }
    }
  }
  return embedder;
}

function getLunrIndex(index: ApiIndex): lunr.Index {
  if (!lunrIdx || indexedApi !== index) {
    lunrIdx = buildLunrIndex(index);
    indexedApi = index;
    console.error(`lunr index: ${Object.keys(lunrIdx).length} fields`);
  }
  return lunrIdx;
}

function extractVector(result: any): number[] {
  if (Array.isArray(result)) return result as number[];
  if (result?.data instanceof Float32Array)
    return Array.from(result.data);
  if (result?.ort_tensor?.cpuData)
    return Array.from(result.ort_tensor.cpuData);
  if (result?.data) return Array.from(result.data);
  if (typeof result?.[Symbol.iterator] === "function")
    return Array.from(result);
  return [];
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  if (magA === 0 || magB === 0) return 0;
  return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

export async function search(
  query: string,
  options?: {
    kind?: string;
    limit?: number;
    semantic?: boolean;
  }
): Promise<{
  types: TypeIndexEntry[];
  members: { id: string; kind: string; score: number; typeName: string }[];
}> {
  const index = loadIndex();
  const li = getLunrIndex(index);
  const kind = options?.kind;
  const limit = options?.limit ?? 20;
  const useSemantic = options?.semantic !== false && process.env.SBOX_KNOWLEDGE_OFFLINE !== "1";

  // Pass 1: lunr keyword search
  let lunrResults: lunr.Index.Result[];
  try { lunrResults = li.search(query); }
  catch { lunrResults = li.search(query.replace(/[^\w\s.]/g, " ")); }

  const seen = new Set<string>();
  const uniqueResults: { ref: string; score: number }[] = [];
  for (const r of lunrResults) {
    if (!seen.has(r.ref)) {
      seen.add(r.ref);
      uniqueResults.push({ ref: r.ref, score: r.score });
    }
  }

  // Augment with substring matches from the token-based fallback
  // (lunr uses whole-word tokens; substring catches partial matches like "pawn" in "spawn")
  if (uniqueResults.length < 20) {
    const tokens = query
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, " ")
      .split(/\s+/)
      .filter((t) => t.length >= 2);

    for (const entry of index.searchIndex) {
      if (entry.kind === "type" && (!kind || kind === "type" || kind === "all")) {
        let score = 0;
        for (const t of tokens) {
          if (entry.id.toLowerCase().includes(t)) score += 2;
          for (const et of entry.tokens) {
            if (et.includes(t)) score += 0.5;
          }
        }
        if (score > 0 && !seen.has(entry.id)) {
          seen.add(entry.id);
          uniqueResults.push({ ref: entry.id, score: score * 0.4 }); // lower weight than lunr
        }
      }
    }
  }

  console.error(
    `lunr: ${lunrResults.length} raw → ${uniqueResults.length} unique`
  );

  // Pass 2: semantic re-ranking (if enabled and results exist)
  if (useSemantic && uniqueResults.length > 0) {
    try {
      const embed = await getEmbedder();

      // Generate query embedding
      const qEmb = await embed(query, { pooling: "mean", normalize: true });
      const queryVec = extractVector(qEmb);

      if (queryVec.length === 0) {
        console.error("semantic: empty query embedding, skipping");
      } else {
        const top = uniqueResults.slice(
          0,
          Math.min(uniqueResults.length, 50)
        );
        const scored: {
          ref: string;
          lunrScore: number;
          semanticScore: number;
          combined: number;
        }[] = [];

        for (const c of top) {
          const typeInfo =
            index.types[c.ref] ??
            index.types[c.ref.substring(0, c.ref.lastIndexOf("."))];
          const namespace = typeInfo?.Namespace ?? "";
          const summary = typeInfo?.Summary ?? "";
          const name = c.ref.includes(".")
            ? c.ref.substring(c.ref.lastIndexOf(".") + 1)
            : c.ref;
          const text = [name, namespace, summary].filter(Boolean).join(" ");

          if (!text || text.trim().length === 0) {
            scored.push({ ref: c.ref, lunrScore: c.score, semanticScore: 0, combined: c.score * 0.3 });
            continue;
          }

          try {
            const tEmb = await embed(text, {
              pooling: "mean",
              normalize: true,
            });
            const textVec = extractVector(tEmb);
            const sim = cosineSimilarity(queryVec, textVec);
            scored.push({
              ref: c.ref,
              lunrScore: c.score,
              semanticScore: sim,
              combined: c.score * 0.3 + sim * 0.7,
            });
          } catch {
            scored.push({
              ref: c.ref,
              lunrScore: c.score,
              semanticScore: 0,
              combined: c.score * 0.3,
            });
          }
        }

        scored.sort((a, b) => b.combined - a.combined);
        uniqueResults.length = 0;
        uniqueResults.push(
          ...scored.map((s) => ({ ref: s.ref, score: s.combined }))
        );

        console.error(
          `semantic: re-ranked ${scored.length} candidates`
        );
      }
    } catch (err: any) {
      console.error(
        `semantic: failed (${err.message}), using lunr-only results`
      );
    }
  }

  // Split results into types and members
  const types: TypeIndexEntry[] = [];
  const members: {
    id: string;
    kind: string;
    score: number;
    typeName: string;
  }[] = [];

  const entries = new Map(index.searchIndex.map(entry => [entry.id, entry]));
  for (const { ref, score } of uniqueResults) {
    const searchEntry = entries.get(ref);

    if (
      searchEntry?.kind === "type" &&
      (!kind || kind === "type" || kind === "all")
    ) {
      const typeEntry = index.types[ref];
      if (typeEntry) types.push(typeEntry);
    } else if (
      searchEntry &&
      searchEntry.kind !== "type" &&
      (!kind || kind === searchEntry.kind || kind === "all")
    ) {
      members.push({
        id: ref,
        kind: searchEntry.kind,
        score,
        typeName: ref.substring(0, ref.lastIndexOf(".")),
      });
    }
  }

  return {
    types: types.slice(0, limit),
    members: members.slice(0, limit * 2),
  };
}
