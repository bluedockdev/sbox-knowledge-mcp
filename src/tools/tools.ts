import { existsSync, readFileSync, readdirSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { z } from "zod";
import type { ApiType, ApiMethod, ApiField, TypeIndexEntry } from "../index/schema.js";
import {
  loadIndex,
  getTypeDetails,
  findByAttribute,
} from "../index/loader.js";
import { search } from "../index/search.js";
import { searchDocs, getDoc } from "../index/docs-search.js";
import { exec } from "../knowledge/engine.js";
import { currentSnapshot } from "../knowledge/installed.js";
import { sourceProvenance } from "../knowledge/online.js";
import { diffApi, knowledgeStatus, lookupApi, refreshKnowledge, sourceLookup } from "../knowledge/queries.js";
import { smokeApi } from "../knowledge/smoke.js";
import { formatSmokeReport } from "../knowledge/reports.js";

const exactType = {
  fullName: z.string().describe("Fully qualified installed type name or T: XML documentation ID"),
  member: z.string().optional().describe("Exact XML documentation ID for one overload, or a member name to list its overloads"),
  assembly: z.string().optional().describe("Assembly name for ambiguous types"),
  build: z.string().optional().describe("Indexed build digest or unique prefix from knowledge_status"),
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(100).optional(),
};

const smokeInput = { fullName: exactType.fullName, member: exactType.member, assembly: exactType.assembly,
  engines: z.array(z.string()).max(24).optional().describe("Configured installation aliases or detected Steam release/staging names. Omit to check all discovered installations."),
  format: z.enum(["json", "markdown"]).optional().describe("Use markdown for a shareable report without installation paths or raw errors") };

export const tools = {
  smoke_api: {
    description: "Compare one type or member across configured installed s&box versions without starting an editor. Reports differences and missing installations independently.",
    inputSchema: smokeInput,
  },
  knowledge_status: {
    description: "Report selected and indexed engine builds, staleness, running editor discovery, and independent online source revisions.",
    inputSchema: { includeBuilds: z.boolean().optional().default(false).describe("List retained builds for lookup and comparison") },
  },
  refresh_knowledge: {
    description: "Manually verify installed fingerprints, refresh online sources, or start both. By default returns while work is in progress.",
    inputSchema: { scope: z.enum(["installed", "online", "all"]).optional().default("installed"), wait: z.boolean().optional().default(false) },
  },
  lookup_api: {
    description: "Read exact installed metadata, XML documentation and overload IDs for a type or member in a selected or retained build.",
    inputSchema: exactType,
  },
  api_availability: {
    description: "Report visibility, installed reference context, editor-only status, and evidence for sandbox gameplay access to an exact symbol.",
    inputSchema: exactType,
  },
  get_managed_source: {
    description: "Read an exact .cs or .razor file from a cached Git revision of Facepunch managed source or a configured example. Returns build correspondence and line numbers.",
    inputSchema: { path: z.string().optional(), fullName: exactType.fullName.optional(), member: exactType.member,
      assembly: exactType.assembly, source: z.string().optional(), build: exactType.build,
      startLine: z.number().int().min(1).optional(), limit: z.number().int().min(1).max(500).optional() },
  },
  diff_api: {
    description: "Compare installed API signatures, removals, and obsolete transitions across retained build digests.",
    inputSchema: { from: z.string(), to: z.string(), fullName: z.string().optional(), includeInternal: z.boolean().optional(),
      limit: z.number().int().min(1).max(100).optional() },
  },
  search_api: {
    description:
      "Search the s&box API for types, methods, and properties. " +
      "Uses lunr for fast keyword matching, with optional semantic re-ranking " +
      "for better relevance on natural-language queries like 'how do I spawn an entity'. " +
      "Returns matching API members with their summaries. " +
      "Use this to discover classes, methods, and events relevant to your task.",
    inputSchema: {
      query: z.string().describe("Search query, e.g. 'DamageInfo' or 'spawn entity'"),
      kind: z
        .enum(["type", "method", "property", "field", "constructor", "all"])
        .optional()
        .default("all")
        .describe("Filter by member kind"),
      semantic: z
        .boolean()
        .optional()
        .default(true)
        .describe("Enable semantic re-ranking for natural language queries"),
    },
  },

  get_type: {
    description:
      "Get complete information about a specific s&box type. " +
      "Returns base type, methods, properties, fields, attributes, and documentation. " +
      "Use this after discovering a type name via search_api.",
    inputSchema: {
      fullName: z
        .string()
        .describe("Fully qualified type name, e.g. 'Sandbox.DamageInfo' or 'Sandbox.Pawn'"),
    },
  },

  find_usages: {
    description:
      "Find everywhere a given type is used across the s&box API. " +
      "Shows types that use it as a return type, parameter type, property type, or field type. " +
      "Helpful for understanding how a type fits into the larger API.",
    inputSchema: {
      fullName: z
        .string()
        .describe("Fully qualified type name to find usages of"),
    },
  },

  find_by_attribute: {
    description:
      "Find all API members decorated with a specific attribute. " +
      "Useful for finding patterns like all [Rpc] methods, all [ConVar] properties, " +
      "all [Event] attributes, or all types inheriting from a base class.",
    inputSchema: {
      attribute: z
        .string()
        .describe("Attribute or base type to search for, e.g. 'Rpc', 'GameEvent', 'ConVar'"),
    },
  },

  get_examples: {
    description:
      "Get curated usage examples for a specific s&box type or concept. " +
      "These are hand-written examples showing idiomatic usage patterns. " +
      "Use 'repos' to list known public s&box repositories that contain full example projects.",
    inputSchema: {
      topic: z
        .string()
        .describe("Topic to find examples for, e.g. 'Pawn', 'Rpc', 'UI', 'Inventory', or 'repos' to list repositories"),
    },
  },

  get_sbox_source: {
    description:
      "Scrape source code from a s&box platform repo (sbox.game/{owner}/{project}/source). " +
      "Launches a headless browser to render the Blazor page and extract the source content. " +
      "Without a file path, lists all files in the repo with their doc summaries. " +
      "With a file path, shows the full source of that file. " +
      "Use this when you need to read actual code from a s&box repo that isn't mirrored on GitHub.",
    inputSchema: {
      url: z
        .string()
        .describe("Full URL to the source page, e.g. 'https://sbox.game/facepunch/ss2/source'"),
      file: z
        .string()
        .optional()
        .describe("Optional file path within the repo, e.g. 'code/MyPawn.cs'"),
    },
  },

  search_docs: {
    description:
      "Search the s&box engine documentation (from the Facepunch/sbox-docs repo). " +
      "Searches across all 200+ markdown docs covering features, code, networking, " +
      "rendering, UI, gameplay, and more. " +
      "Returns matching doc sections with headings and excerpts. " +
      "Use this for conceptual and 'how to' questions that go beyond the API reference.",
    inputSchema: {
      query: z
        .string()
        .describe("Search query, e.g. 'network RPC ownership' or 'HUD panels'"),
      category: z
        .string()
        .optional()
        .describe("Optional filter by top-level category, e.g. 'networking', 'ui', 'rendering', 'code'"),
      source: z
        .string()
        .optional()
        .describe("Optional filter by doc source repo name (e.g. 'sbox-docs', or a shaders repo if configured)"),
      limit: z
        .number()
        .optional()
        .default(10)
        .describe("Max results to return"),
    },
  },

  get_doc: {
    description:
      "Get the full content of a specific s&box documentation page. " +
      "Use search_docs first to find the relevant doc, then call this with its path. " +
      "Returns the complete markdown content of the doc.",
    inputSchema: {
      path: z
        .string()
        .describe("Doc path, e.g. 'networking/rpc-messages' or 'networking/rpc-messages.md'"),
    },
  },
};

export type ToolName = keyof typeof tools;

export async function handleToolCall(
  name: ToolName,
  args: Record<string, unknown>
): Promise<string> {
  switch (name) {
    case "smoke_api": {
      const { format, ...request } = z.object(smokeInput).parse(args);
      const report = await smokeApi(request);
      return format === "markdown" ? formatSmokeReport(report) : JSON.stringify(report, null, 2);
    }
    case "knowledge_status": return knowledgeStatus(args.includeBuilds === true);
    case "refresh_knowledge": return refreshKnowledge((args.scope ?? "installed") as "installed" | "online" | "all", args.wait === true);
    case "lookup_api": return lookupApi(z.object(exactType).parse(args));
    case "api_availability": return lookupApi(z.object(exactType).parse(args), true);
    case "get_managed_source": return sourceLookup(args as Parameters<typeof sourceLookup>[0]);
    case "diff_api": return diffApi(args as Parameters<typeof diffApi>[0]);
    case "search_api": {
      const query = args.query as string;
      const kind = (args.kind as string) ?? "all";
      const semantic = args.semantic !== false && /\s/.test(query);
      const results: string[] = [];

      const { types, members } = await search(query, {
        kind: kind === "all" ? undefined : (kind as any),
        limit: 20,
        semantic,
      });

      if (types.length > 0) {
        results.push("## Types\n");
        for (const t of types) {
          results.push(formatTypeEntry(t));
        }
        results.push("");
      }

      if (members.length > 0) {
        results.push("## Members\n");
        for (const m of members) {
          const brief = m.summary?.slice(0, 120) ?? "";
          results.push(
            `- **${m.id}** (${m.kind})${brief ? ` — ${brief}` : ""}`
          );
        }
        results.push("");
      }

      if (results.length === 0) {
        return `No results found for "${query}". Try broader or different search terms.`;
      }
      return results.join("\n");
    }

    case "get_type": {
      const fullName = args.fullName as string;
      const store = currentSnapshot()?.store;
      const t = store ? store.preferredType(fullName) : getTypeDetails().get(fullName);
      if (!t) {
        return `Type "${fullName}" not found. Use search_api to find the correct name.`;
      }
      return formatFullType(t);
    }

    case "find_usages": {
      const store = currentSnapshot()?.store;
      const typeDetails = store ? undefined : getTypeDetails();
      const fullName = args.fullName as string;
      const t = store ? store.preferredType(fullName) : typeDetails?.get(fullName);
      if (!t) {
        return `Type "${fullName}" not found. Use search_api to find the correct name.`;
      }

      const usages = store?.usages(fullName) ?? [];

      for (const other of typeDetails?.values() ?? []) {
        if (other.FullName === fullName) continue;

        for (const m of [...(other.Methods ?? []), ...(other.Constructors ?? [])]) {
          if ("ReturnType" in m && (m as ApiMethod).ReturnType === fullName) {
            usages.push(`- Return type of **${m.FullName}**`);
          }
          for (const p of m.Parameters ?? []) {
            if (p.Type === fullName) {
              usages.push(`- Parameter \`${p.Name}\` of **${m.FullName}**`);
            }
          }
        }
        for (const p of other.Properties ?? []) {
          if (p.ReturnType === fullName) {
            usages.push(`- Type of property **${p.FullName}**`);
          }
        }
        for (const f of other.Fields ?? []) {
          if ((f as ApiField).FieldType === fullName) {
            usages.push(`- Type of field **${f.FullName}**`);
          }
        }
      }

      if (usages.length === 0 && t.BaseType) {
        const subtypes = store?.subtypes(fullName) ?? [...(typeDetails?.values() ?? [])]
          .filter(st => st.BaseType === fullName).map(st => st.FullName);
        usages.push(...subtypes.map(name => `- **${name}** extends ${fullName}`));
      }

      if (t.BaseType) {
        usages.push(`- **${t.FullName}** extends **${t.BaseType}**`);
      }

      if (usages.length === 0) {
        return `No usages found for "${fullName}" in the API schema.`;
      }
      return `## Usages of ${fullName}\n\n${usages.join("\n")}`;
    }

    case "find_by_attribute": {
      const attr = args.attribute as string;
      const store = currentSnapshot()?.store;
      const index = store ? undefined : loadIndex();
      const legacy = index ? findByAttribute(attr, index) : [];
      const matches = store?.attributes(attr) ?? legacy.slice(0, 50).map(m => ({ ...m,
        summary: index?.types[m.targetType]?.Summary, total: legacy.length }));
      const results = matches.map(m => `- **${m.id}** (${m.targetType})${m.summary ? ` — ${m.summary.slice(0, 100)}` : ""}`);
      const remaining = (matches[0]?.total ?? 0) - matches.length;
      if (remaining > 0) results.push(`... and ${remaining} more`);

      if (results.length === 0) {
        return `No members found with attribute matching "${attr}".`;
      }
      return `## Members with \`${attr}\`\n\n${results.join("\n")}`;
    }

    case "get_examples": {
      const topic = (args.topic as string).toLowerCase();
      if (!/^[a-z0-9_. -]+$/.test(topic) || topic === "." || topic === "..") return "Supply an example topic name.";
      const __dirname = dirname(fileURLToPath(import.meta.url));
      const examplesPath = resolve(__dirname, "../../examples");

      const isRepos = topic === "repos" || topic === "repositories" || topic === "projects";
      const exampleFile = isRepos
        ? resolve(examplesPath, "repos.txt")
        : resolve(examplesPath, `${topic}.md`);

      if (!existsSync(exampleFile)) {
        // List available examples
        const available = readdirSync(examplesPath)
          .filter((f) => f.endsWith(".md") || (isRepos && f.endsWith(".txt")))
          .map((f) => f.replace(/\.(md|txt)$/, ""));
        const hint = available.length > 0 ? ` Available topics: ${available.join(", ")}.` : "";
        return `No examples found for "${topic}".${hint}`;
      }
      return `Example provenance: curated examples, unmatched to installed build.\n\n${readFileSync(exampleFile, "utf-8")}`;
    }

    case "get_sbox_source": {
      const url = new URL(args.url as string);
      if (url.protocol !== "https:" || url.hostname !== "sbox.game" || url.username || url.password || url.port) {
        return "This tool only works with sbox.game source URLs.";
      }
      if (process.env.SBOX_KNOWLEDGE_OFFLINE === "1") return "Platform source requires a connection. Use get_managed_source for cached Git content.";

      const __dirname = dirname(fileURLToPath(import.meta.url));
      const rootDir = resolve(__dirname, "../..");
      const scriptPath = resolve(rootDir, "src/tools/scrape-sbox-source.ts");
      const fileArgs = args.file ? [String(args.file)] : [];

      try {
        const { stdout } = await exec(
          process.execPath, ["--import", "tsx", scriptPath, url.href, ...fileArgs],
          {
            cwd: rootDir,
            encoding: "utf-8",
            timeout: 120000,
            maxBuffer: 50 * 1024 * 1024,
          }
        );
        return `Source provenance: sbox.game platform source, unmatched to installed build.\n\n${stdout}`;
      } catch (e: any) {
        return `Failed to scrape source: ${e.stderr || e.message}`;
      }
    }

    case "search_docs": {
      const query = args.query as string;
      const category = args.category as string | undefined;
      const source = args.source as string | undefined;
      const limit = (args.limit as number) ?? 10;

      let hits;
      try {
        hits = searchDocs(query, { category, source, limit });
      } catch (e: any) {
        return `Docs index not available: ${e.message}`;
      }

      if (hits.length === 0) {
        return `No docs found for "${query}". Try different terms or a broader query.`;
      }

      const lines: string[] = [
        `## Docs matching "${query}"\n`,
        ...hits.map(
          (h, i) =>
            `${i + 1}. **${h.title}** — \`${h.heading}\` (${h.path})\n` +
            `   ${sourceProvenance(h.source)}\n` +
            `   ${h.excerpt}`
        ),
      ];
      return lines.join("\n");
    }

    case "get_doc": {
      const path = (args.path as string).replace(/^\.md$/, "").replace(/^\.\//, "");
      const doc = getDoc(path);
      if (!doc) {
        return `Doc "${path}" not found. Use search_docs to find available docs.`;
      }

      const out: string[] = [`# ${doc.title}`, `**Source:** ${sourceProvenance(doc.source)}`, `**Category:** ${doc.category}`, `**Path:** ${doc.path}`, ""];
      for (const section of doc.sections) {
        out.push(`## ${section.heading}`, "", section.content, "");
      }
      return out.join("\n");
    }

    default:
      return `Unknown tool: ${name}`;
  }
}

function formatTypeEntry(t: TypeIndexEntry): string {
  let kind = "class";
  if (t.IsInterface) kind = "interface";
  else if (t.IsEnum) kind = "enum";
  else if (t.IsStruct) kind = "struct";

  const label = `- **${t.FullName}** (${kind})`;
  const meta = [t.BaseType ? `: ${t.BaseType}` : "", t.Group ? ` [${t.Group}]` : ""]
    .filter(Boolean)
    .join("");
  const summary = t.Summary ? ` — ${t.Summary.slice(0, 150)}` : "";

  return `${label}${meta}${summary}`;
}

function formatFullType(t: ApiType): string {
  const lines: string[] = [];

  let kind = "class";
  if (t.IsInterface) kind = "interface";
  else if (t.IsEnum) kind = "enum";
  else if (t.IsValueType && !t.IsEnum) kind = "struct";
  else if (t.IsAttribute) kind = "attribute";

  lines.push(`# ${t.FullName} (${kind})`);

  if (t.Documentation?.Summary) {
    lines.push(`\n${t.Documentation.Summary}`);
  }

  const meta: string[] = [];
  if (t.Accessibility) meta.push(`Visibility: ${t.Accessibility}${t.ExternallyVisible ? "" : " (internal implementation)"}`);
  if (t.Assembly === "Sandbox.Tools") meta.push("Editor-only reference assembly");
  if (t.Obsolete) meta.push("Obsolete");
  if (t.BaseType) meta.push(`Base: \`${t.BaseType}\``);
  if (t.Assembly) meta.push(`Assembly: ${t.Assembly}`);
  if (t.Group) meta.push(`Group: ${t.Group}`);
  if (meta.length) lines.push(`\n${meta.join(" | ")}`);

  if (t.Attributes?.length) {
    const attrs = t.Attributes.map((a) => {
      const args = a.ConstructorArguments?.length
        ? `(${a.ConstructorArguments.join(", ")})`
        : "";
      return `[\`${a.FullName}${args}\`]`;
    }).join("\n");
    lines.push(`\n## Attributes\n${attrs}`);
  }

  if (t.Documentation?.Remarks) {
    lines.push(`\n## Remarks\n${t.Documentation.Remarks}`);
  }

  if (t.Properties?.length) {
    const sorted = [...t.Properties].filter((p) => p.IsPublic);
    if (sorted.length) {
      lines.push(`\n## Properties (${sorted.length})`);
      for (const p of sorted) {
        const flags = [
          p.IsStatic ? "static" : "",
          p.IsVirtual ? "virtual" : "",
          p.IsOverride ? "override" : "",
          p.IsProtected ? "protected" : "",
        ].filter(Boolean);
        const flagStr = flags.length ? `[${flags.join(" ")}] ` : "";
        const summary = p.Documentation?.Summary
          ? ` — ${p.Documentation.Summary.slice(0, 100)}`
          : "";
        lines.push(
          `- ${flagStr}**${p.Name}** : \`${p.ReturnType}\`${summary}`
        );
      }
    }
  }

  if (t.Methods?.length) {
    const sorted = [...t.Methods].filter((m) => m.IsPublic);
    if (sorted.length) {
      lines.push(`\n## Methods (${sorted.length})`);
      for (const m of sorted) {
        const flags = [
          m.IsStatic ? "static" : "",
          m.IsVirtual ? "virtual" : "",
          m.IsOverride ? "override" : "",
          m.IsProtected ? "protected" : "",
          m.IsExtension ? "extension" : "",
        ].filter(Boolean);
        const flagStr = flags.length ? `[${flags.join(" ")}] ` : "";
        const params = (m.Parameters ?? [])
          .map((p) => {
            const mods = [p.Out ? "out " : "", p.Ref ? "ref " : "", p.In ? "in " : ""].join("");
            const def = p.Default ? ` = ${p.Default}` : "";
            return `${mods}\`${p.Type}\` ${p.Name}${def}`;
          })
          .join(", ");
        const summary = m.Documentation?.Summary
          ? ` — ${m.Documentation.Summary.slice(0, 100)}`
          : "";
        lines.push(
          `- ${flagStr}**${m.Name}**(${params}) : \`${m.ReturnType}\`${summary}`
        );
      }
    }
  }

  if (t.Constructors?.length) {
    const sorted = [...t.Constructors].filter((c) => c.IsPublic);
    if (sorted.length) {
      lines.push(`\n## Constructors (${sorted.length})`);
      for (const c of sorted) {
        const params = (c.Parameters ?? [])
          .map((p) => {
            const def = p.Default ? ` = ${p.Default}` : "";
            return `\`${p.Type}\` ${p.Name}${def}`;
          })
          .join(", ");
        lines.push(`- **${t.Name}**(${params})`);
      }
    }
  }

  if (t.Fields?.length) {
    const sorted = [...t.Fields].filter((f) => f.IsPublic);
    if (sorted.length) {
      lines.push(`\n## Fields (${sorted.length})`);
      for (const f of sorted) {
        const flags = [
          f.IsStatic ? "static" : "",
        ].filter(Boolean);
        const flagStr = flags.length ? `[${flags.join(" ")}] ` : "";
        const summary = f.Documentation?.Summary
          ? ` — ${f.Documentation.Summary.slice(0, 100)}`
          : "";
        lines.push(`- ${flagStr}**${f.Name}** : \`${f.FieldType}\`${summary}`);
      }
    }
  }

  return lines.join("\n");
}
