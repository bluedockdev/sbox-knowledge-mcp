import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { configuration, discover, type Installation } from "./engine.js";
import { snapshotForInstallation, type Build } from "./installed.js";
import { compareDeclarations, smokeSignature } from "./queries.js";
import { formatSmokeReport } from "./reports.js";

export interface SmokeRequest { fullName: string; member?: string; assembly?: string; engines?: string[] }
interface Job { name: string; installation?: Installation; error?: string }
type Signature = ReturnType<typeof smokeSignature>;
type Result = Signature["result"] & { engine: string; build: Omit<Build, "fingerprints"> & { fingerprintCount: number }; path: string };
type Missing = { engine: string; status: "unavailable"; error: string; path?: string };
type CompletedJob = { outcome: Result; declarations: Signature["declarations"] } | { outcome: Missing; declarations?: never };

function steamName(installation: Installation): string | undefined {
  const steam = installation.steam;
  if (!steam?.buildId) return;
  if (steam.branch === "public") return "release";
  if (steam.branch === "staging") return "staging";
}

export function smokeJobs(found: Installation[], configured: string[], engines?: string[]): Job[] {
  const steamMatches = (name: string) => found.filter(i => steamName(i) === name);
  function match(name: string): Job {
    const explicit = found.find(i => i.aliases.includes(name)) ?? found.find(i => i.path === name);
    if (explicit) return { name, installation: explicit };
    if (configured.includes(name)) return { name, error: "The configured engine path is unavailable." };
    const matches = steamMatches(name);
    if (matches.length === 1) return { name, installation: matches[0] };
    if (matches.length > 1) return { name, error: "Multiple Steam installations match. Specify a configured alias or a discovered path." };
    return { name, error: "No usable installation for this name. Check the configured engine path." };
  }
  if (engines?.length) return [...new Set(engines)].map(match);
  return [
    ...found.map(installation => {
      const inferred = steamName(installation);
      const automatic = inferred && !configured.includes(inferred) && steamMatches(inferred).length === 1 ? inferred : undefined;
      return { name: installation.aliases[0] ?? automatic ?? installation.path, installation };
    }),
    ...configured.filter(name => !found.some(i => i.aliases.includes(name))).map(match),
  ];
}

export async function smokeApi(request: SmokeRequest) {
  const jobs = smokeJobs(discover().installations, Object.keys(configuration().installations ?? {}), request.engines);
  const completed: CompletedJob[] = [];
  for (let i = 0; i < jobs.length; i += 2) {
    completed.push(...await Promise.all(jobs.slice(i, i + 2).map(async ({ name, installation, error }): Promise<CompletedJob> => {
      if (!installation) return { outcome: { engine: name, status: "unavailable", error: error ?? "No usable installation" } };
      try {
        const snapshot = await snapshotForInstallation(installation);
        const { id, version, branch, steamBuildId, sourceCommitHint, releaseJob, buildFlavor, indexedAt, fingerprints } = snapshot.build;
        const build = { id, version, branch, steamBuildId, sourceCommitHint, releaseJob, buildFlavor, indexedAt, fingerprintCount: Object.keys(fingerprints).length };
        const { result, declarations } = smokeSignature(snapshot, request.fullName, request.member, request.assembly);
        return { outcome: { engine: name, path: installation.path, build, ...result }, declarations };
      } catch (error) {
        return { outcome: { engine: name, status: "unavailable", path: installation.path, error: (error as Error).message } };
      }
    })));
  }
  const outcomes = completed.map(job => job.outcome);
  const verified = completed.filter((job): job is Extract<CompletedJob, { outcome: Result }> => !!job.declarations);
  const builds = new Set(verified.map(job => job.outcome.build.id));
  const signatures = new Set(verified.map(({ outcome }) => outcome.status === "present" ? `${outcome.status}:${outcome.signature}` : outcome.status));
  const complete = outcomes.length > 0 && outcomes.length === verified.length;
  const [baseline, ...others] = verified;
  const comparisons = baseline ? others.filter(job => job.outcome.build.id !== baseline.outcome.build.id).map(job => ({
    engine: job.outcome.engine, build: job.outcome.build.id, ...compareDeclarations(baseline.declarations, job.declarations, 15),
  })) : [];
  return { scope: "installed API metadata", observedAt: new Date().toISOString(), fullName: request.fullName, member: request.member,
    verdict: signatures.size > 1 ? "differences-found" : complete && builds.size > 1 ? "consistent" : "insufficient-coverage",
    complete, distinctBuilds: builds.size, outcomes, baseline: baseline && { engine: baseline.outcome.engine, build: baseline.outcome.build.id }, comparisons,
    runtime: "For behavioral parity, run the same controlled reproduction separately on each available build. These checks read metadata without launching the editor." };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { values } = parseArgs({ options: { type: { type: "string" }, member: { type: "string" },
      assembly: { type: "string" }, engine: { type: "string", multiple: true }, format: { type: "string", default: "json" } } });
    if (!values.type) throw new Error("Usage: npm run smoke:api -- --type Sandbox.Rigidbody [--engine release --engine staging] [--format markdown]");
    if (values.format !== "json" && values.format !== "markdown") throw new Error("Format must be json or markdown");
    const report = await smokeApi({ fullName: values.type, member: values.member, assembly: values.assembly, engines: values.engine });
    console.log(values.format === "markdown" ? formatSmokeReport(report) : JSON.stringify(report, null, 2));
    if (report.verdict === "differences-found") process.exitCode = 1;
    else if (report.verdict === "insufficient-coverage" || !report.complete) process.exitCode = 2;
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 2;
  }
}
