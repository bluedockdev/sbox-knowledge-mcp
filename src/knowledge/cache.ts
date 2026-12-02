import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { cache, exec } from "./engine.js";

const sourceMode = import.meta.url.endsWith(".ts");
export const worker = fileURLToPath(new URL(sourceMode ? "./worker.ts" : "./worker.js", import.meta.url));

export async function readJson<T>(path: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(path, "utf8")) as T; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

export async function publishJson(path: string, value: unknown): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value));
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function withStage<T>(parent: string, task: (path: string) => Promise<T>): Promise<T> {
  await mkdir(parent, { recursive: true });
  const stage = await mkdtemp(join(parent, ".work-"));
  try { return await task(stage); }
  finally { await rm(stage, { recursive: true, force: true }); }
}

export async function runWorker(lock: string, args: string[], environment?: NodeJS.ProcessEnv): Promise<void> {
  const lockPath = join(cache, "locks", `${lock}.sqlite`);
  await mkdir(dirname(lockPath), { recursive: true });
  const entry = sourceMode ? ["--import", "tsx", worker] : [worker];
  try {
    await exec(process.execPath, [...entry, lockPath, ...args], {
      timeout: 14 * 60_000, maxBuffer: 1024 * 1024, windowsHide: true,
      env: environment ? { ...process.env, ...environment } : undefined,
    });
  } catch (error) {
    const failure = error as Error & { stderr?: string };
    throw new Error(failure.stderr?.trim().slice(-1200) || failure.message.split("\n")[0]);
  }
}
