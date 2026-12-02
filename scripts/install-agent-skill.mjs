import { lstat, mkdir, realpath, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const checkout = fileURLToPath(new URL("../", import.meta.url));
const names = { codex: ".agents/skills", claude: ".claude/skills", antigravity: ".gemini/config/skills" };
const canonical = path => process.platform === "win32" ? path.toLowerCase() : path;

async function installedAt(target, source) {
  try {
    const item = await lstat(target);
    if (item.isSymbolicLink() && canonical(await realpath(target).catch(() => "")) === canonical(source)) return true;
    throw new Error(`An existing skill at ${target} is managed separately`);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export async function installAgentSkill(profile, agents = Object.keys(names)) {
  const source = await realpath(join(checkout, "skills/sbox-knowledge"));
  const targets = [...new Set(agents)].map(agent => {
    if (!Object.hasOwn(names, agent)) throw new Error(`Unknown agent ${agent}. Choose codex, claude, or antigravity.`);
    return join(profile, names[agent], "sbox-knowledge");
  });
  const pending = [];
  for (const target of targets) if (!await installedAt(target, source)) pending.push(target);
  for (const target of pending) {
    await mkdir(dirname(target), { recursive: true });
    try { await symlink(source, target, process.platform === "win32" ? "junction" : "dir"); }
    catch (error) {
      if (error.code !== "EEXIST" || !await installedAt(target, source)) throw error;
    }
  }
  return targets;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  try {
    const paths = await installAgentSkill(homedir(), args.length ? args : undefined);
    for (const path of paths) console.log(`sbox-knowledge skill linked at ${path}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
