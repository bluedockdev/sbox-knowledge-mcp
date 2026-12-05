import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  createStdioClient,
  extractToolText,
  FIXTURE_INDEX_DIR,
  ROOT_DIR,
} from "./helpers/mcp-client.js";

type Provider = "openai" | "anthropic" | "gemini";

interface LlmPromptCase {
  id: string;
  prompt: string;
  expectedToolsAny: string[];
  expectedAnswerContains: string[];
  expectedAnswerContainsAny?: string[];
  forbiddenAnswerContains?: string[];
}

interface ToolTraceEntry {
  tool: string;
  args: Record<string, unknown>;
  isError: boolean;
  durationMs: number;
  resultPreview: string;
}

interface CaseEvalResult {
  id: string;
  prompt: string;
  passed: boolean;
  failures: string[];
  answer: string;
  toolTrace: ToolTraceEntry[];
  durationMs: number;
}

interface McpToolDef {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

const DEFAULT_MODELS: Record<Provider, string> = {
  openai: "gpt-4o-mini",
  anthropic: "claude-3-5-haiku-latest",
  gemini: "gemini-2.5-flash",
};

function parseArgs(argv: string[]) {
  let provider: Provider | undefined =
    (process.env.LLM_PROVIDER as Provider | undefined) || undefined;
  let model = process.env.LLM_MODEL || "";
  let caseId = "";
  let indexDir = process.env.SBOX_INDEX_DIR || "";
  let maxTurns = 6;
  let outPath = "";
  let dryRun = false;
  let disableSemantic = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--provider" && argv[i + 1]) provider = argv[++i] as Provider;
    else if (arg === "--model" && argv[i + 1]) model = argv[++i];
    else if (arg === "--case" && argv[i + 1]) caseId = argv[++i];
    else if (arg === "--index-dir" && argv[i + 1]) indexDir = argv[++i];
    else if (arg === "--fixtures") indexDir = FIXTURE_INDEX_DIR;
    else if (arg === "--max-turns" && argv[i + 1]) maxTurns = parseInt(argv[++i], 10);
    else if (arg === "--out" && argv[i + 1]) outPath = argv[++i];
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--disable-semantic") disableSemantic = true;
    else if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    }
  }

  if (!provider) {
    if (process.env.OPENAI_API_KEY || process.env.OPENAI_BASE_URL) provider = "openai";
    else if (process.env.ANTHROPIC_API_KEY) provider = "anthropic";
    else if (process.env.GEMINI_API_KEY) provider = "gemini";
  }

  return {
    provider,
    model,
    caseId,
    indexDir: indexDir || resolve(ROOT_DIR, "index"),
    maxTurns,
    outPath,
    dryRun,
    disableSemantic,
  };
}

function printUsage(): void {
  console.log(`Usage: npm run test:llm -- [options]

Options:
  --provider <openai|anthropic|gemini>  LLM provider (or LLM_PROVIDER env)
  --model <name>                        Model name (or LLM_MODEL env)
  --case <id>                           Run a single prompt case by id
  --index-dir <path>                    Override SBOX_INDEX_DIR
  --fixtures                            Use tests/fixtures/index instead of live index/
  --max-turns <n>                       Max tool-calling rounds per prompt (default: 6)
  --disable-semantic                    Set SBOX_DISABLE_SEMANTIC=1 on MCP server
  --out <path>                          Write JSON report to file
  --dry-run                             Validate MCP startup & tool schemas without calling an LLM
`);
}

function sanitizeJsonSchema(
  schema: unknown,
  stripUnsupportedGeminiFields = false
): Record<string, unknown> {
  if (!schema || typeof schema !== "object") {
    return { type: "object", properties: {} };
  }
  const clone: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(schema as Record<string, unknown>)) {
    if (key === "$schema") continue;
    if (stripUnsupportedGeminiFields && (key === "additionalProperties" || key === "default")) {
      continue;
    }
    if (Array.isArray(val)) {
      clone[key] = val.map((item) =>
        item && typeof item === "object"
          ? sanitizeJsonSchema(item, stripUnsupportedGeminiFields)
          : item
      );
    } else if (val && typeof val === "object") {
      clone[key] = sanitizeJsonSchema(val, stripUnsupportedGeminiFields);
    } else {
      clone[key] = val;
    }
  }
  return clone;
}

function toOpenAiTools(mcpTools: McpToolDef[]) {
  return mcpTools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description ?? "",
      parameters: sanitizeJsonSchema(t.inputSchema),
    },
  }));
}

function toAnthropicTools(mcpTools: McpToolDef[]) {
  return mcpTools.map((t) => ({
    name: t.name,
    description: t.description ?? "",
    input_schema: sanitizeJsonSchema(t.inputSchema),
  }));
}

function toGeminiTools(mcpTools: McpToolDef[]) {
  return [
    {
      functionDeclarations: mcpTools.map((t) => ({
        name: t.name,
        description: t.description ?? "",
        parameters: sanitizeJsonSchema(t.inputSchema, true),
      })),
    },
  ];
}

async function callMcpToolRecorded(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  trace: ToolTraceEntry[]
): Promise<string> {
  const started = Date.now();
  const raw = await client.callTool({ name, arguments: args });
  const durationMs = Date.now() - started;
  const output = extractToolText(raw);
  trace.push({
    tool: name,
    args,
    isError: output.isError,
    durationMs,
    resultPreview:
      output.text.length > 240 ? output.text.slice(0, 240) + "..." : output.text,
  });
  return output.text;
}

async function runWithOpenAi(
  client: Client,
  mcpTools: McpToolDef[],
  systemPrompt: string,
  userPrompt: string,
  model: string,
  maxTurns: number
): Promise<{ answer: string; toolTrace: ToolTraceEntry[] }> {
  const baseUrl = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
  const apiKey = process.env.OPENAI_API_KEY || "ollama";
  const tools = toOpenAiTools(mcpTools);
  const trace: ToolTraceEntry[] = [];

  const messages: Array<Record<string, unknown>> = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ];

  for (let turn = 0; turn < maxTurns; turn++) {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages,
        tools,
        tool_choice: "auto",
      }),
    });

    if (!res.ok) {
      throw new Error(`OpenAI API error ${res.status}: ${await res.text()}`);
    }

    const data = (await res.json()) as {
      choices?: Array<{
        message?: {
          role: string;
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
    };

    const msg = data.choices?.[0]?.message;
    if (!msg) throw new Error("OpenAI response missing choices[0].message");
    messages.push(msg as Record<string, unknown>);

    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      return { answer: msg.content ?? "", toolTrace: trace };
    }

    for (const tc of msg.tool_calls) {
      let args: Record<string, unknown> = {};
      try {
        args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch {
        args = {};
      }
      const resultText = await callMcpToolRecorded(client, tc.function.name, args, trace);
      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: resultText,
      });
    }
  }

  throw new Error(`Exceeded maxTurns=${maxTurns} without final answer`);
}

async function runWithAnthropic(
  client: Client,
  mcpTools: McpToolDef[],
  systemPrompt: string,
  userPrompt: string,
  model: string,
  maxTurns: number
): Promise<{ answer: string; toolTrace: ToolTraceEntry[] }> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is required for provider=anthropic");
  const tools = toAnthropicTools(mcpTools);
  const trace: ToolTraceEntry[] = [];

  const messages: Array<{ role: string; content: unknown }> = [
    { role: "user", content: userPrompt },
  ];

  for (let turn = 0; turn < maxTurns; turn++) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: 1024,
        system: systemPrompt,
        tools,
        messages,
      }),
    });

    if (!res.ok) {
      throw new Error(`Anthropic API error ${res.status}: ${await res.text()}`);
    }

    const data = (await res.json()) as {
      content?: Array<{
        type: string;
        text?: string;
        id?: string;
        name?: string;
        input?: Record<string, unknown>;
      }>;
    };

    const blocks = data.content ?? [];
    messages.push({ role: "assistant", content: blocks });

    const toolUses = blocks.filter((b) => b.type === "tool_use");
    if (toolUses.length === 0) {
      const answer = blocks
        .filter((b) => b.type === "text" && b.text)
        .map((b) => b.text as string)
        .join("\n");
      return { answer, toolTrace: trace };
    }

    const toolResults: Array<Record<string, unknown>> = [];
    for (const tu of toolUses) {
      const resultText = await callMcpToolRecorded(
        client,
        tu.name ?? "",
        tu.input ?? {},
        trace
      );
      toolResults.push({
        type: "tool_result",
        tool_use_id: tu.id,
        content: resultText,
      });
    }
    messages.push({ role: "user", content: toolResults });
  }

  throw new Error(`Exceeded maxTurns=${maxTurns} without final answer`);
}

async function runWithGemini(
  client: Client,
  mcpTools: McpToolDef[],
  systemPrompt: string,
  userPrompt: string,
  model: string,
  maxTurns: number
): Promise<{ answer: string; toolTrace: ToolTraceEntry[] }> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY is required for provider=gemini");
  const tools = toGeminiTools(mcpTools);
  const trace: ToolTraceEntry[] = [];

  const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [
    { role: "user", parts: [{ text: userPrompt }] },
  ];

  for (let turn = 0; turn < maxTurns; turn++) {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents,
          tools,
        }),
      }
    );

    if (!res.ok) {
      throw new Error(`Gemini API error ${res.status}: ${await res.text()}`);
    }

    const data = (await res.json()) as {
      candidates?: Array<{
        content?: {
          role?: string;
          parts?: Array<{
            text?: string;
            functionCall?: { name: string; args?: Record<string, unknown> };
          }>;
        };
      }>;
    };

    const parts = data.candidates?.[0]?.content?.parts ?? [];
    contents.push({
      role: "model",
      parts: parts as Array<Record<string, unknown>>,
    });

    const fnCalls = parts.filter((p) => p.functionCall);
    if (fnCalls.length === 0) {
      const answer = parts
        .filter((p) => typeof p.text === "string")
        .map((p) => p.text as string)
        .join("\n");
      return { answer, toolTrace: trace };
    }

    const fnResponses: Array<Record<string, unknown>> = [];
    for (const fc of fnCalls) {
      const call = fc.functionCall!;
      const resultText = await callMcpToolRecorded(
        client,
        call.name,
        call.args ?? {},
        trace
      );
      fnResponses.push({
        functionResponse: {
          name: call.name,
          response: { content: resultText },
        },
      });
    }
    contents.push({ role: "user", parts: fnResponses });
  }

  throw new Error(`Exceeded maxTurns=${maxTurns} without final answer`);
}

function gradeCase(
  testCase: LlmPromptCase,
  answer: string,
  trace: ToolTraceEntry[]
): string[] {
  const failures: string[] = [];
  const calledTools = new Set(trace.map((t) => t.tool));

  if (testCase.expectedToolsAny.length > 0) {
    const usedExpected = testCase.expectedToolsAny.some((t) => calledTools.has(t));
    if (!usedExpected) {
      failures.push(
        `Expected at least one tool in [${testCase.expectedToolsAny.join(", ")}], called: [${[...calledTools].join(", ")}]`
      );
    }
  }

  for (const needle of testCase.expectedAnswerContains) {
    if (!answer.toLowerCase().includes(needle.toLowerCase())) {
      failures.push(`Answer missing required text: ${JSON.stringify(needle)}`);
    }
  }

  if (
    testCase.expectedAnswerContainsAny &&
    testCase.expectedAnswerContainsAny.length > 0
  ) {
    const ok = testCase.expectedAnswerContainsAny.some((n) =>
      answer.toLowerCase().includes(n.toLowerCase())
    );
    if (!ok) {
      failures.push(
        `Answer missing any of: ${JSON.stringify(testCase.expectedAnswerContainsAny)}`
      );
    }
  }

  for (const forbidden of testCase.forbiddenAnswerContains ?? []) {
    if (answer.toLowerCase().includes(forbidden.toLowerCase())) {
      failures.push(`Answer contained forbidden text: ${JSON.stringify(forbidden)}`);
    }
  }

  return failures;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const distEntry = resolve(ROOT_DIR, "dist/server-stdio.js");
  if (!existsSync(distEntry)) {
    console.error("dist/server-stdio.js not found. Run 'npm run build:raw' first.");
    process.exit(1);
  }

  const casesPath = resolve(ROOT_DIR, "tests/cases/llm-prompts.json");
  const allCases = JSON.parse(readFileSync(casesPath, "utf-8")) as LlmPromptCase[];
  const cases = opts.caseId
    ? allCases.filter((c) => c.id === opts.caseId)
    : allCases;

  if (cases.length === 0) {
    console.error(`No prompt cases matched (caseId=${opts.caseId || "*"}).`);
    process.exit(1);
  }

  if (!opts.dryRun && !opts.provider) {
    console.error(
      "No LLM provider configured. Set OPENAI_API_KEY, OPENAI_BASE_URL, ANTHROPIC_API_KEY, or GEMINI_API_KEY (or pass --dry-run)."
    );
    process.exit(1);
  }

  const conn = await createStdioClient({
    indexDir: opts.indexDir,
    disableSemantic: opts.disableSemantic,
  });

  try {
    const listed = await conn.client.listTools();
    const mcpTools: McpToolDef[] = listed.tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema as Record<string, unknown>,
    }));
    const instructions =
      conn.client.getInstructions() ??
      "You are connected to the sbox-knowledge-mcp server. Always use tools to verify answers.";

    if (opts.dryRun) {
      const openaiTools = toOpenAiTools(mcpTools);
      const anthropicTools = toAnthropicTools(mcpTools);
      const geminiTools = toGeminiTools(mcpTools);
      console.log(
        `[dry-run] Connected to MCP STDIO server (indexDir=${opts.indexDir}).`
      );
      console.log(
        `[dry-run] Converted ${mcpTools.length} tools for openai (${openaiTools.length}), anthropic (${anthropicTools.length}), gemini (${geminiTools[0].functionDeclarations.length}).`
      );
      console.log(`[dry-run] Planned prompt cases (${cases.length}):`);
      for (const c of cases) {
        console.log(`  - ${c.id}: ${c.prompt}`);
      }
      return;
    }

    const provider = opts.provider!;
    const model = opts.model || DEFAULT_MODELS[provider];
    console.log(
      `Running ${cases.length} LLM prompt eval(s) via provider=${provider}, model=${model}, indexDir=${opts.indexDir}\n`
    );

    const results: CaseEvalResult[] = [];

    for (const c of cases) {
      const started = Date.now();
      let answer = "";
      let trace: ToolTraceEntry[] = [];
      let failures: string[] = [];

      try {
        const res =
          provider === "openai"
            ? await runWithOpenAi(
                conn.client,
                mcpTools,
                instructions,
                c.prompt,
                model,
                opts.maxTurns
              )
            : provider === "anthropic"
              ? await runWithAnthropic(
                  conn.client,
                  mcpTools,
                  instructions,
                  c.prompt,
                  model,
                  opts.maxTurns
                )
              : await runWithGemini(
                  conn.client,
                  mcpTools,
                  instructions,
                  c.prompt,
                  model,
                  opts.maxTurns
                );

        answer = res.answer;
        trace = res.toolTrace;
        failures = gradeCase(c, answer, trace);
      } catch (err: any) {
        failures = [`Execution error: ${err.message || err}`];
      }

      const durationMs = Date.now() - started;
      const passed = failures.length === 0;
      results.push({
        id: c.id,
        prompt: c.prompt,
        passed,
        failures,
        answer,
        toolTrace: trace,
        durationMs,
      });

      const status = passed ? "PASS" : "FAIL";
      const toolsSummary =
        trace.map((t) => `${t.tool}(${t.durationMs}ms)`).join(" -> ") || "none";
      console.log(`[${status}] ${c.id} (${durationMs}ms) | tools: ${toolsSummary}`);
      if (!passed) {
        for (const f of failures) console.log(`  - ${f}`);
      }
    }

    if (opts.outPath) {
      writeFileSync(
        resolve(opts.outPath),
        JSON.stringify({ provider, model, results }, null, 2)
      );
      console.log(`\nWrote JSON report to ${resolve(opts.outPath)}`);
    }

    const failedCount = results.filter((r) => !r.passed).length;
    console.log(
      `\nSummary: ${results.length - failedCount}/${results.length} passed.`
    );
    if (failedCount > 0) process.exitCode = 1;
  } finally {
    await conn.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
