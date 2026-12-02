import { writeInstalled } from "./installed.js";
import { writeOnline } from "./online.js";
import { DatabaseSync } from "node:sqlite";
import { toNamespacedPath } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [lockPath, task, ...args] = process.argv.slice(2);
const lock = new DatabaseSync(toNamespacedPath(lockPath));
try {
  // Keep the lock in the writer process. SQLite releases it if the writer is killed.
  const deadline = Date.now() + 10 * 60_000;
  for (;;) {
    try { lock.exec("BEGIN IMMEDIATE"); break; }
    catch (error) {
      if (![5, 6].includes((error as { errcode?: number }).errcode ?? 0) || Date.now() >= deadline) throw error;
      await delay(250);
    }
  }
  if (task === "installed") await writeInstalled(args[0], args[1], args[2] === "true");
  else if (task === "online") await writeOnline(args[0] === "true");
  else throw new Error("Unknown knowledge cache writer task");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  lock.close();
}
