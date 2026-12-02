import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
for (const project of ["pipeline/InstalledApi", "pipeline/SboxKnowledgePipeline"]) {
  const { error, status } = spawnSync(process.env.SBOX_KNOWLEDGE_DOTNET || "dotnet",
    ["build", project, "-c", "Release", "--nologo"], { cwd: root, stdio: "inherit", windowsHide: true });
  if (error) throw error;
  if (status !== 0) process.exit(status ?? 1);
}
