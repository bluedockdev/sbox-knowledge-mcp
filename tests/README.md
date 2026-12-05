# MCP Test Suite

This test suite verifies `sbox-knowledge-mcp` across PR branches: MCP protocol handshakes (In-Memory, STDIO, and Streamable HTTP), all 8 tool handlers, deterministic golden prompt/query workflows, and optional live LLM prompt evaluations.

## Quickstart (Local PR Branch)

```bash
# Typecheck both src/ and tests/
npm run typecheck

# Run everything (unit + STDIO + HTTP + live-index golden queries if index/ exists)
npm test

# Run individual layers
npm run test:unit       # Fast fixture-backed unit & golden query tests
npm run test:protocol   # Real STDIO (dist/server-stdio.js) & HTTP (dist/server.js) subprocess tests
npm run test:live       # Strictly requires built index/ (or SBOX_INDEX_DIR)
```

## Golden Prompt & Query Cases

Deterministic prompt-to-tool expectations live in `tests/cases/golden-queries.json`:
- `"scope": "both"` cases run against **both** the self-contained fixture index (`tests/fixtures/index/`) and your real built `index/`.
- `"scope": "live-only"` cases run only in `tests/live-index.test.ts` against the real s&box API/docs index.

To add a regression test for a prompt or bug fix, append a case with its expected tool sequence and assertions (`contains`, `containsAny`, `notContains`, `regex`, `isError`) to `tests/cases/golden-queries.json`.

## Optional LLM Prompt Evaluation (`test:llm`)

Send natural-language prompts from `tests/cases/llm-prompts.json` to an LLM connected to the real `dist/server-stdio.js` MCP server and verify both tool selection and answer content:

```bash
# Validate MCP startup & tool schema conversion without calling any LLM API
npm run test:llm -- --dry-run

# OpenAI
OPENAI_API_KEY=... npm run test:llm -- --provider openai --model gpt-4o-mini

# Local Ollama / LM Studio (OpenAI-compatible endpoint)
OPENAI_BASE_URL=http://localhost:11434/v1 npm run test:llm -- --provider openai --model llama3.1

# Anthropic or Gemini
ANTHROPIC_API_KEY=... npm run test:llm -- --provider anthropic
GEMINI_API_KEY=... npm run test:llm -- --provider gemini
```

Useful flags:
- `--case <id>` — run one prompt case from `tests/cases/llm-prompts.json`
- `--fixtures` — point the MCP server at `tests/fixtures/index` instead of `index/`
- `--index-dir <path>` — override `SBOX_INDEX_DIR`
- `--disable-semantic` — skip loading the local semantic re-ranking model
- `--out report.json` — save full tool traces and answers to JSON

## Self-Hosted GitHub Actions Runner

PR checks run via `.github/workflows/pr-tests.yml` with `runs-on: self-hosted`:
1. Ensure your VM runner has **Node.js** installed and labels matching `self-hosted`.
2. By default, PR runs execute `npm run typecheck` and `npm run test:ci` (unit, STDIO, HTTP, and live-index tests if `index/` or `SBOX_INDEX_DIR` is present).
3. *(Recommended)* Build the real index once on your VM and set the GitHub repository variable `SBOX_INDEX_DIR` to that folder path so every PR branch automatically runs the `live-index` golden queries without rebuilding the index on every PR.
