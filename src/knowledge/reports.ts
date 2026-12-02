import type { compareDeclarations, diffApiResult } from "./queries.js";
import type { smokeApi } from "./smoke.js";

function code(value: string): string {
  const text = value.replace(/[\r\n\t]/g, " ");
  const fence = "`".repeat(1 + Math.max(0, ...(text.match(/`+/g) ?? []).map(run => run.length)));
  return `${fence} ${text} ${fence}`;
}

const safeLabel = (label?: string): string | undefined => label && /^[a-z0-9._-]{1,100}$/i.test(label) ? label : undefined;

function buildDetails(build: { id: string; version?: string; branch?: string; steamBuildId?: string }): string {
  const label = [safeLabel(build.version), safeLabel(build.branch), safeLabel(build.steamBuildId) && `Steam ${build.steamBuildId}`].filter(Boolean).join(" · ");
  return [label, code(build.id)].filter(Boolean).join(" · ");
}

type Changes = ReturnType<typeof compareDeclarations>;
function changeRows(delta: Changes): string[] {
  const rows: string[] = [];
  for (const id of delta.added.ids) rows.push(`- Added ${code(id)}`);
  for (const id of delta.removed.ids) rows.push(`- Removed ${code(id)}`);
  for (const entry of delta.changed.details) rows.push(`- Changed ${code(entry.id)} (${entry.fields.join(", ")})`);
  for (const id of delta.newlyObsolete.ids) rows.push(`- Newly obsolete ${code(id)}`);
  for (const id of delta.noLongerObsolete.ids) rows.push(`- No longer obsolete ${code(id)}`);
  const total = delta.added.total + delta.removed.total + delta.changed.total + delta.newlyObsolete.total + delta.noLongerObsolete.total;
  if (total > rows.length) rows.push(`- ${total - rows.length} more entries`);
  return rows.length > 0 ? rows : ["- No declaration changes for this symbol."];
}

export function formatDiffReport(fullName: string, diff: Awaited<ReturnType<typeof diffApiResult>>): string {
  return ["# s&box API diff", "", `**Type** ${code(fullName)}`, "", `**Base build** ${buildDetails(diff.from)}`,
    "", `**Compared build** ${buildDetails(diff.to)}`, "", "## Changes", "", ...changeRows(diff)].join("\n");
}

export function formatSmokeReport(report: Awaited<ReturnType<typeof smokeApi>>): string {
  const baseline = report.baseline;
  const names = new Map(report.outcomes.map(({ engine }, index) => [engine, safeLabel(engine) ?? `Installation ${index + 1}`]));
  const results: string[] = [];
  for (const outcome of report.outcomes) {
    const name = names.get(outcome.engine);
    if (outcome.status === "unavailable") results.push(`- **${name}** Installation unavailable or metadata could not be read.`);
    else results.push(`- **${name}** ${buildDetails(outcome.build)} · ${code(outcome.status)}${outcome.status === "present" ? ` · signature ${code(outcome.signature)}` : ""}`);
  }

  const comparisons = report.comparisons.flatMap(({ engine, build, ...delta }) =>
    ["", `### ${names.get(engine)} · ${code(build)}`, "", ...changeRows(delta)]);
  return ["# s&box API smoke report", "", `**Type** ${code(report.fullName)}`,
    ...(report.member ? ["", `**Member** ${code(report.member)}`] : []),
    "", `**Checked at** ${report.observedAt}`, "", `**Verdict** ${code(report.verdict)}`,
    "", `**Coverage** ${report.distinctBuilds} distinct ${report.distinctBuilds === 1 ? "build" : "builds"}. ${report.complete ? "All requested installations checked." : "Some requested installations could not be checked."}`,
    "", "## Engine results", "", ...(results.length ? results : ["No usable installations were found."]),
    ...(baseline && comparisons.length ? ["", `## Changes from ${names.get(baseline.engine)} · ${code(baseline.build)}`, ...comparisons] : []),
    "", report.runtime].join("\n");
}
