import { readFileSync, writeFileSync, existsSync, readdirSync } from "fs";
import { resolve, join, dirname, relative, sep } from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { parse } from "node-html-parser";
import type { DocEntry, DocSection, DocSource, DocsIndex } from "../index/schema.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..", "..");
const sourcesPath = resolve(rootDir, "docs", "sources.txt");
const docsDir = resolve(rootDir, "docs");
const outputPath = resolve(rootDir, "index", "docs.json");

interface ParsedDoc {
  title: string;
  icon?: string;
  category?: string;
  sections: DocSection[];
}

interface Frontmatter {
  title?: string;
  icon?: string;
  category?: string;
  body: string;
}

function parseFrontmatter(content: string): Frontmatter {
  const fm: Record<string, string> = {};
  let body = content;

  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (m) {
    const lines = m[1];
    for (const line of lines.split("\n")) {
      const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (kv) fm[kv[1].trim()] = kv[2].trim().replace(/^["']|["']$/g, "");
    }
    body = content.slice(m[0].length);
  }
  return { title: fm.title, icon: fm.icon, category: fm.category, body };
}

/** Convert an HTML doc into markdown-ish sections, preserving code blocks. */
function parseHtml(html: string): ParsedDoc {
  const root = parse(html);

  // Custom <article-header name="..." icon="..." category="..."> provides metadata
  let title = "";
  let icon = "";
  let category = "";

  const header = root.querySelector("article-header");
  if (header) {
    title = header.getAttribute("name") ?? "";
    icon = header.getAttribute("icon") ?? "";
    category = header.getAttribute("category") ?? "";
  }
  if (!title) {
    const t = root.querySelector("title");
    title = t?.text?.trim() ?? "";
  }

  // Walk the article body; capture headings + code blocks + text
  const article = root.querySelector(".Article") ?? root;
  const sections: DocSection[] = [];
  let currentHeading = title || "Introduction";
  let currentLines: string[] = [];

  const flush = () => {
    const content = currentLines.join("\n").trim();
    if (content) sections.push({ heading: currentHeading, content });
    currentLines = [];
  };

  const walk = (node: any) => {
    if (!node) return;
    if (node.nodeType === 3) {
      // text node
      const text = (node.text ?? "").trim();
      if (text) currentLines.push(text);
      return;
    }
    const tag = (node.tagName ?? "").toLowerCase();
    if (tag === "script" || tag === "style" || tag === "nav" || tag === "header" || tag === "footer") return;

    if (/^h[1-4]$/.test(tag)) {
      const text = node.text?.trim();
      if (text) {
        flush();
        currentHeading = text;
      }
      return;
    }

    if (tag === "pre") {
      const code = node.text?.trim();
      if (code) currentLines.push("```\n" + code + "\n```");
      return;
    }

    if (tag === "br") {
      currentLines.push("");
      return;
    }

    // For block-level containers, add spacing
    if (["p", "li", "div", "ul", "ol", "tr", "table", "hr", "info", "article-ref"].includes(tag)) {
      if (tag === "hr") {
        flush();
        return;
      }
      const text = (node.text ?? "").trim();
      if (text) currentLines.push(text);
      currentLines.push("");
      return;
    }

    // Recurse into children
    if (node.childNodes && node.childNodes.length) {
      for (const child of node.childNodes) walk(child);
    } else if (node.text?.trim()) {
      currentLines.push(node.text.trim());
    }
  };

  for (const child of article.childNodes ?? []) walk(child);
  flush();

  if (sections.length === 0) {
    sections.push({ heading: title || "Documentation", content: article.text?.trim() ?? "" });
  }

  return { title, icon, category, sections };
}

function splitSections(title: string, body: string): DocSection[] {
  const lines = body.split("\n");
  const sections: DocSection[] = [];
  let currentHeading = title;
  let currentLines: string[] = [];

  const flush = () => {
    const content = currentLines.join("\n").trim();
    if (content) {
      sections.push({ heading: currentHeading, content });
    }
    currentLines = [];
  };

  for (const line of lines) {
    const hm = line.match(/^#{1,4}\s+([^\r\n]+)/);
    if (hm) {
      flush();
      currentHeading = hm[1].trim();
    } else {
      currentLines.push(line);
    }
  }
  flush();

  if (sections.length === 0) {
    sections.push({ heading: title, content: body.trim() });
  }
  return sections;
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory() && ![".git", "node_modules"].includes(entry.name)) {
      out.push(...walk(full));
    } else if (entry.isFile() && /\.(md|html?)$/i.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

export function readSources(): DocSource[] {
  if (!existsSync(sourcesPath)) {
    console.error(`Doc sources config not found: ${sourcesPath}`);
    throw new Error(`Missing ${sourcesPath}`);
  }
  const sources: DocSource[] = [];
  for (const raw of readFileSync(sourcesPath, "utf-8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [name, url, subdir] = line.split("|").map((s) => s.trim());
    if (name && url) {
      sources.push({ name, url, subdir: subdir || undefined });
    }
  }
  if (sources.length === 0) {
    console.error(`No doc sources configured in ${sourcesPath}`);
    throw new Error(`No documentation sources configured`);
  }
  return sources;
}

export function buildDocsIndex(sources: DocSource[], locate = (source: DocSource) => resolve(docsDir, source.name)): DocsIndex {
  const docs: DocEntry[] = [];
  let sectionCount = 0;

  for (const source of sources) {
    const repoDir = locate(source);
    const root = source.subdir ? resolve(repoDir, source.subdir) : repoDir;

    if (!existsSync(root)) {
      console.error(
        `[${source.name}] not found at ${root}. Clone it first:\n` +
          `  git clone --depth 1 ${source.url} docs/${source.name}`
      );
      throw new Error(`Missing documentation checkout for ${source.name}`);
    }

    const files = walk(root);

    for (const file of files) {
      const isHtml = /\.html?$/.test(file);
      const rel = relative(root, file).split(sep).join("/");
      const id = `${source.name}/${rel.replace(/\.(md|html?)$/i, "")}`;
      const dirCategory = rel.split("/")[0] ?? "";

      const raw = readFileSync(file, "utf-8");

      let title: string;
      let icon: string | undefined;
      let category: string;
      let sections: DocSection[];

      if (isHtml) {
        const parsed = parseHtml(raw);
        title = parsed.title;
        icon = parsed.icon;
        category = parsed.category || dirCategory;
        sections = parsed.sections;
      } else {
        const fm = parseFrontmatter(raw);
        title = fm.title ?? "";
        if (!title) {
          const h1 = fm.body.match(/^#\s+(.+)$/m);
          title = h1 ? h1[1].trim() : id.split("/").pop() ?? id;
        }
        icon = fm.icon;
        category = dirCategory;
        sections = splitSections(title, fm.body);
      }

      sectionCount += sections.length;

      docs.push({
        id,
        title,
        category,
        source: source.name,
        path: `${source.name}/${rel}`,
        icon,
        sections,
      });
    }
  }

  docs.sort((a, b) => a.id.localeCompare(b.id));

  return {
    version: "1.0.0",
    builtAt: new Date().toISOString(),
    sources,
    docs,
    docCount: docs.length,
    sectionCount,
  };

}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const index = buildDocsIndex(readSources());
  writeFileSync(outputPath, JSON.stringify(index, null, 2));
  console.log(`Wrote docs index: ${index.docCount} docs, ${index.sectionCount} sections → ${outputPath}`);
}
