import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const tscBin = resolve(rootDir, "node_modules/typescript/bin/tsc");

const mode = process.argv[2] ?? "all";

const SUITES = {
  unit: {
    build: false,
    requireLive: false,
    files: ["tests/unit.tools.test.ts"],
  },
  protocol: {
    build: true,
    requireLive: false,
    files: ["tests/mcp-stdio.test.ts", "tests/mcp-http.test.ts"],
  },
  live: {
    build: true,
    requireLive: true,
    files: ["tests/live-index.test.ts"],
  },
  ci: {
    build: true,
    requireLive: false,
    files: [
      "tests/unit.tools.test.ts",
      "tests/mcp-stdio.test.ts",
      "tests/mcp-http.test.ts",
      "tests/live-index.test.ts",
    ],
  },
  all: {
    build: true,
    requireLive: false,
    files: [
      "tests/unit.tools.test.ts",
      "tests/mcp-stdio.test.ts",
      "tests/mcp-http.test.ts",
      "tests/live-index.test.ts",
    ],
  },
};

const suite = SUITES[mode];
if (!suite) {
  console.error(
    `Unknown test mode "${mode}". Expected one of: ${Object.keys(SUITES).join(", ")}`
  );
  process.exit(1);
}

if (suite.build) {
  const build = spawnSync(process.execPath, [tscBin], {
    cwd: rootDir,
    stdio: "inherit",
  });
  if (build.status !== 0) {
    process.exit(build.status ?? 1);
  }
}

const env = { ...process.env };
if (suite.requireLive && !env.SBOX_REQUIRE_LIVE_INDEX) {
  env.SBOX_REQUIRE_LIVE_INDEX = "1";
}

const testArgs = ["--import", "tsx", "--test", ...suite.files];
const result = spawnSync(process.execPath, testArgs, {
  cwd: rootDir,
  stdio: "inherit",
  env,
});

process.exit(result.status ?? 1);
