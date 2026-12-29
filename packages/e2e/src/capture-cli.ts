/**
 * capture-cli.ts — the `pnpm e2e:capture` CLI logic.
 *
 * Fixes the audit's "output-path divergence" finding: writes the corpus
 * triple `corpus/<scenario>/<framework>.{native,agjson,coverage}.json` (the
 * path replay.ts / regen.test.ts actually read) PLUS a provenance sidecar
 * (`<framework>.provenance.json`, kind:"capture", real metadata) — instead of
 * the dead `scenarios/<scenario>/cassette.json` the previous inline
 * capture.ts CLI wrote (a format with ZERO readers).
 *
 * NAMING NOTE: `<scenario>` names a `scenarios/<scenario>/scenario.json`
 * definition (prompt/mcpServers/steer) — the CURRENT scenario-AUTHORING
 * namespace. It is independent of the corpus/ directory names already
 * committed (text-tool-turn, app-spec, complete-result, convergence-echo) —
 * those predate this CLI's wiring and were captured/hand-authored through a
 * different, undocumented-CLI process (each cassette's provenance sidecar
 * records its source). Running this CLI against an existing `scenarios/<name>` writes/
 * overwrites `corpus/<name>/`; it does NOT retroactively regenerate the
 * differently-named legacy corpus entries. Bridging the two namespaces is a
 * separate concern, out of scope here.
 *
 * TWO layers, split for testability (mirrors capture.ts's own
 * deps-injection discipline):
 *   - `runCaptureAndWrite` — keyless-testable via a fake CaptureDeps (exactly
 *     like capture.test.ts drives runCapture). Takes an explicit `outDir` so
 *     tests never touch the real corpus/ directory.
 *   - `runCaptureCli` — the real-wiring entry: OPERATOR-GATED key-presence
 *     check (fails fast, before booting any mock server or allocating a
 *     port), reads `scenarios/<scenario>/scenario.json`, lazily imports the
 *     chosen framework's real capture agent + normalizer, and calls
 *     `runCaptureAndWrite` with `outDir = corpus/<scenario>`.
 *
 * RUNNER CHOICE: `tsx` is NOT
 * a workspace dependency — verified empirically (`node_modules/tsx` absent;
 * adding it would mean a NEW tool for a single script). Node 24's built-in
 * TS type-stripping (`node script.ts`, no flag needed) was tried directly and
 * rejected: it strips types but does NOT resolve the TS convention of
 * `.js`-suffixed relative specifiers to `.ts` files, so any multi-file `.ts`
 * module (i.e. every file in this package) fails to resolve its own imports
 * (`ERR_MODULE_NOT_FOUND` — verified empirically against replay.ts). This
 * package already establishes a vitest-env-gated runner convention for
 * exactly this "not part of the CI gate, operator invokes on demand" shape —
 * `regen.test.ts` (`REGEN=1 npx vitest run ... regen.test.ts`).
 * `capture-cli.test.ts`'s gated suite mirrors it:
 *
 *   CAPTURE=1 CAPTURE_SCENARIO=<scenario> CAPTURE_FRAMEWORK=<claude|openai|adk|vercel|pi> \
 *     ANTHROPIC_API_KEY=... pnpm e2e:capture
 *
 * A claude capture also needs CAPTURE_DOLLARS=<the sum that was agreed>: it goes through the relay (parity/proxy.ts), which
 * holds the key, stops at that sum, and knows a price only for the models in its PRICES.
 *
 * (`pnpm e2e:capture` = `vitest run --config ../../vitest.config.ts
 * src/capture-cli.test.ts`, per package.json — the explicit `--config` is
 * required since vitest 5, which no longer resolves a parent config; the
 * root config supplies the `@silverprotocol/*` src aliases.)
 */
import { CARRY_ALL } from "./carry-all.js";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Normalizer } from "@silverprotocol/core";
import type { Framework } from "./census.js";
import { census } from "./census.js";
import { serveMock } from "./mcp-mocks/serve.js";
import { Scenario } from "./scenario.js";
import { runCapture, type CaptureDeps, type CaptureRunOptions, type Cassette } from "./capture.js";
import type { ProvenanceSidecar } from "./provenance.js";
import { refuseRedirects } from "./no-redirects.js";
import { startRelayProxy } from "./parity/proxy.js";
import { overPiRecords } from "./pi-record.js";
import { piKeyEnvVar } from "./agents/pi/provider.js";

const require = createRequire(import.meta.url);
const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The env var each framework's capture agent reads its provider key from. */
const KEY_ENV_VAR: Record<Framework, string> = {
  claude: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  adk: "GOOGLE_API_KEY",
  // The vercel capture runs the @ai-sdk/openai provider — same key as "openai" — unless the scenario names another.
  vercel: "OPENAI_API_KEY",
  // The default model's key. The pi agent picks the provider by model id, so a
  // CAPTURE_MODEL of another vendor needs that vendor's key (piKeyEnvVar).
  pi: "OPENAI_API_KEY",
};

/** The key a scenario's `vercelProvider` or `openaiModelApi` needs. */
const PROVIDER_KEY_ENV_VAR: Record<NonNullable<Scenario["vercelProvider"] | Scenario["openaiModelApi"]>, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  google: "GOOGLE_API_KEY",
  "openai-chat": "OPENAI_API_KEY",
  "chat-completions": "OPENAI_API_KEY",
  "ai-sdk-anthropic": "ANTHROPIC_API_KEY",
  "ai-sdk-google": "GOOGLE_API_KEY",
};

/** The npm package whose installed `package.json#version` is this
 *  framework's `sdkVersion` provenance field. */
const SDK_PACKAGE: Record<Framework, string> = {
  claude: "@anthropic-ai/claude-agent-sdk",
  openai: "@openai/agents",
  adk: "@google/adk",
  vercel: "ai",
  pi: "@earendil-works/pi-agent-core",
};

/** The default model each capture agent uses when `CaptureRunOptions.model`
 *  is not set. This table is the SINGLE authority: the `?? "<model>"`
 *  fallback literals inside each agents/<fw>/run.ts are CLI-unreachable
 *  (capture-cli always resolves a model and capture.ts always forwards it)
 *  and have drifted behind — do not read them as defaults. Overridable
 *  per-run via the `CAPTURE_MODEL` env var (see `resolveModel` below) —
 *  e.g. for capturing a newly-released model before it becomes the default
 *  here. */
const DEFAULT_MODEL: Record<Framework, string> = {
  // Policy (two clauses, ruled 2026-09-02 for Claude and 2026-09-05
  // for OpenAI): each default is the newest model live-verified with that facet
  // in the committed corpus (see corpus/*/​*.provenance.json) AND
  // cost-appropriate as the WORKING default — the model every refresh capture
  // and regen pays for. A frontier model at a multiple of the working model's
  // price, or one that cannot switch reasoning off, stays a SEEDED PROBE
  // (echo-fable51, echo-gpt6astra) rather than the default. Bump only after a
  // clean capture at the new model lands as a replay seed.
  // 2026-10-08 (ruled): bumped from claude-sonnet-5. The echo-haiku55 seed
  // (claude-haiku-5-5 @ @anthropic-ai/claude-agent-sdk 0.3.292) landed clean,
  // with the same event shape as the sonnet seeds, and it ran with no thinking
  // (0 thinking tokens) at the capture agent's settings. It is the working
  // default on cost. Consequence to know: CLI 2.1.292 prices the model with
  // costBasis "unknown", so a capture's costUSD for it is the CLI's estimate,
  // not a list price, until a CLI that knows the model lands. Model-named
  // seeds keep their CAPTURE_MODEL; only seeds without a model in their name
  // pick this up, at their next refresh.
  claude: "claude-haiku-5-5",
  // 2026-09-23 (cohort 0.6.3, ruled): bumped from gpt-5.6-sol. The
  // echo-gpt6sol seeds landed clean on both the openai and vercel facets;
  // gpt-6-sol costs HALF of gpt-5.6-sol ($2/$10 vs $4/$20 per MTok) and the API
  // can switch its reasoning off, so it meets both policy clauses. It has no
  // dated snapshot: the id IS the model. Consequence to know: @openai/agents
  // 0.18.0 has no gpt-6-sol setting, so every openai capture now runs at the
  // API-default effort medium (gpt-5.6-sol ran at none) and produces reasoning
  // items; on the Vercel stack gpt-5.6-sol already reasoned, so little changes.
  // 2026-10-28 (ruled): bumped from gpt-6-sol. The echo-gpt61terra seeds landed
  // clean on both the openai and vercel facets (@openai/agents 0.21.0; ai
  // 7.0.153 / @ai-sdk/openai 4.0.102), with no census drops or new fields.
  // gpt-6.1-terra costs HALF of gpt-6-sol ($1/$5 vs $2/$10 per MTok), and the
  // API accepts reasoning effort "none" for it (0 reasoning tokens), so it meets
  // both policy clauses. Reasoning stays at the API default: the openai capture
  // ran at effort medium (30 reasoning tokens) and the vercel one reasoned too
  // (40). Model-named seeds keep their CAPTURE_MODEL; only seeds without a model
  // in their name pick this up, at their next refresh.
  openai: "gpt-6.1-terra",
  // 2026-09-05: bumped from gemini-3.7-flash — the gemini-3.8-flash trio
  // (echo/app-spec/thinking) landed as replay seeds (GA 2026-09-02; same
  // thinking knob, same price). 2026-08-19: 3.6 → 3.7 (workspace#14).
  adk: "gemini-3.8-flash",
  // Same model family as "openai" — the two facets share provider + corpus.
  vercel: "gpt-6.1-terra",
  // The model "openai" and "vercel" use, so the three can be compared.
  pi: "gpt-6.1-terra",
};

/**
 * Resolves the model ID for this capture run: `CAPTURE_MODEL` env var wins
 * when set (non-empty), else the framework's own `DEFAULT_MODEL`. A single
 * env var (not per-framework) is intentional — one capture invocation
 * targets exactly one framework, so there is no ambiguity to disambiguate.
 *
 * Exported for direct unit testing (pure function of env + framework — no
 * need to drive it through the OPERATOR-GATED `runCaptureCli`).
 */
export function resolveModel(framework: Framework): string {
  const override = process.env["CAPTURE_MODEL"];
  return override && override.length > 0 ? override : DEFAULT_MODEL[framework];
}

const FRAMEWORKS: readonly Framework[] = ["claude", "openai", "adk", "vercel", "pi"];

/** Type-predicate guard — no cast on the value. */
export function isFramework(v: string): v is Framework {
  return (FRAMEWORKS as readonly string[]).includes(v);
}

/**
 * Walks up from a resolved module file until it finds the `package.json`
 * whose `name` field matches `pkgName`, and returns its parsed contents.
 *
 * `require.resolve(\`${pkg}/package.json\`)` (the naive approach) THROWS
 * `ERR_PACKAGE_PATH_NOT_EXPORTED` for any package whose `exports` map omits
 * a `./package.json` subpath — verified empirically (the 2026-07-03
 * live capture run): BOTH `@anthropic-ai/claude-agent-sdk` (0.2.141 AND
 * 0.3.199) and `@openai/agents` (0.12.0) have `exports` maps with no
 * `./package.json` entry, so that call silently threw and the caller's
 * try/catch returned `null` for every capture ever run — a bug that never
 * surfaced because no live capture had run before that capture run. The
 * package's own `.` export (its main entry) IS always resolvable, so this
 * walks up from there — bounded to 5 levels (real packages are 0-2 levels
 * deep: e.g. `@anthropic-ai/claude-agent-sdk`'s main is `sdk.mjs` directly in
 * the package root; `@openai/agents`'s main is one level down in `dist/`).
 */
async function readPackageJsonByWalkingUpFrom(
  mainEntryPath: string,
  pkgName: string,
): Promise<{ version?: string } | null> {
  let dir = dirname(mainEntryPath);
  for (let depth = 0; depth < 5; depth++) {
    const candidate = join(dir, "package.json");
    try {
      const raw = await readFile(candidate, "utf8");
      const parsed = JSON.parse(raw) as { name?: string; version?: string };
      if (parsed.name === pkgName) {
        return parsed;
      }
    } catch {
      // Not found at this level (or unparsable) — keep walking up.
    }
    const parent = dirname(dir);
    if (parent === dir) break; // reached filesystem root
    dir = parent;
  }
  return null;
}

/** Reads the installed SDK package's own `package.json#version` — the REAL
 *  resolved version (not the package.json range, which may be a caret).
 *  Exported for direct unit testing (keyless — reads only local
 *  node_modules, no network/API key needed). */
export async function resolveSdkVersion(framework: Framework): Promise<string | null> {
  try {
    const pkgName = SDK_PACKAGE[framework];
    // Pi is ESM-only (no `require` condition), but it exports its package.json.
    const mainEntryPath = require.resolve(framework === "pi" ? `${pkgName}/package.json` : pkgName);
    const parsed = await readPackageJsonByWalkingUpFrom(mainEntryPath, pkgName);
    return parsed?.version ?? null;
  } catch {
    return null;
  }
}

// ─── layer 1: keyless-testable (fake CaptureDeps + explicit outDir) ──────────

/** A new run would put a third party's real pages in the place of the invented ones, and a label beside them that says "capture". */
async function assertNotInvented(outDir: string, framework: Framework): Promise<void> {
  let label: { kind?: unknown };
  try {
    label = JSON.parse(await readFile(join(outDir, `${framework}.provenance.json`), "utf8")) as { kind?: unknown };
  } catch {
    return; // nothing there yet
  }
  if (label.kind === "capture-invented") {
    throw new Error(`e2e:capture: ${outDir} holds a recording with invented content (kind "capture-invented"). A real run would replace that by a third party's text. No capture attempted.`);
  }
}

/**
 * Runs one capture via `runCapture` and writes the corpus triple + a
 * `kind:"capture"` provenance sidecar into `outDir`. Keyless-testable: pass a
 * fake `deps.runAgentCapture` exactly like capture.test.ts does.
 */
export async function runCaptureAndWrite(
  scenario: Scenario,
  deps: CaptureDeps,
  opts: CaptureRunOptions,
  outDir: string,
  provenanceMeta: { sdkVersion: string | null; model: string | null },
): Promise<{ outDir: string; cassette: Cassette }> {
  await assertNotInvented(outDir, opts.framework);
  const cassette = await runCapture(scenario, deps, opts);
  await mkdir(outDir, { recursive: true });

  const provenance: ProvenanceSidecar = {
    kind: "capture",
    capturedAt: new Date().toISOString(),
    sdkVersion: provenanceMeta.sdkVersion,
    model: provenanceMeta.model,
    ...(cassette.runError !== undefined
      ? { note: `expectError seed: the run threw after its last native event: ${cassette.runError}` }
      : {}),
  };

  const fw = opts.framework;
  await Promise.all([
    writeFile(join(outDir, `${fw}.native.json`), JSON.stringify(cassette.native, null, 2) + "\n", "utf8"),
    writeFile(join(outDir, `${fw}.agjson.json`), JSON.stringify(cassette.agjson, null, 2) + "\n", "utf8"),
    writeFile(join(outDir, `${fw}.coverage.json`), JSON.stringify(cassette.coverage, null, 2) + "\n", "utf8"),
    writeFile(join(outDir, `${fw}.provenance.json`), JSON.stringify(provenance, null, 2) + "\n", "utf8"),
    // Ground truth for a state-fold seed: the framework's own session state,
    // read back after the run. Harness data; replay never reads it.
    ...(cassette.sessionState !== undefined
      ? [writeFile(join(outDir, `${fw}.session-state.json`), JSON.stringify(cassette.sessionState, null, 2) + "\n", "utf8")]
      : []),
    // Ground truth for a cross-session seed: two fresh sessions' initial state.
    ...(cassette.crossSessionState !== undefined
      ? [writeFile(join(outDir, `${fw}.cross-session-state.json`), JSON.stringify(cassette.crossSessionState, null, 2) + "\n", "utf8")]
      : []),
  ]);

  return { outDir, cassette };
}

// ─── layer 2: real-wiring CLI entry (OPERATOR-GATED) ─────────────────────────

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr === null || typeof addr === "string") {
        srv.close();
        reject(new Error("Could not get ephemeral port"));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

/**
 * Scenario knobs that change what a capture MEANS, and that only some capture
 * agents honor. `proof` names an export the loaded agent module must have,
 * which shows the running tree implements the knob.
 *
 * Why this exists: on 2026-09-23 a resume-leg capture ran on a lineage whose
 * claude run.ts predated the hook/resume support (a22d669). The agent silently
 * ignored preToolUseDecision and the resume, and recorded a FRESH session under
 * a resume-leg name. A capture must fail before spending an API call instead.
 */
export const KNOB_SUPPORT: Readonly<
  Record<
    "preToolUseDecision" | "resumeFrom" | "toolApproval" | "adkWorkflow" | "adkStateScript" | "adkCrossSessionState" | "adkSafetySettings" | "adkStreamingMode" | "adkOutputSchema" | "adkContextCache" | "claudeSubagents" | "claudeBackgroundCommand" | "claudeLimits" | "openaiHandoff" | "openaiHandoffs" | "adkLive" | "vercelWebSearch" | "vercelProvider" | "openaiModelApi" | "piLateTool" | "piCancel" | "adkOutputKey" | "adkGoogleSearch" | "openaiWebSearch",
    { frameworks: readonly Framework[]; proof?: string | Partial<Record<Framework, string>> }
  >
> = {
  preToolUseDecision: { frameworks: ["claude"], proof: "captureQueryExtras" },
  resumeFrom: { frameworks: ["claude", "openai"], proof: { claude: "captureQueryExtras", openai: "openaiApprovalPlan" } },
  toolApproval: { frameworks: ["openai"], proof: "openaiApprovalPlan" },
  adkWorkflow: { frameworks: ["adk"], proof: "runAdkWorkflowCapture" },
  adkStateScript: { frameworks: ["adk"], proof: "ADK_STATE_TOOL" },
  adkCrossSessionState: { frameworks: ["adk"], proof: "ADK_OTHER_USER_ID" },
  adkSafetySettings: { frameworks: ["adk"], proof: "ADK_SAFETY_SETTINGS" },
  adkStreamingMode: { frameworks: ["adk"], proof: "ADK_STREAMING_MODE" },
  adkOutputSchema: { frameworks: ["adk"], proof: "ADK_OUTPUT_SCHEMA" },
  adkContextCache: { frameworks: ["adk"], proof: "ADK_CONTEXT_CACHE" },
  adkOutputKey: { frameworks: ["adk"], proof: "ADK_OUTPUT_KEY" },
  adkGoogleSearch: { frameworks: ["adk"], proof: "ADK_GOOGLE_SEARCH" },
  // The nested-turn capture ask (2026-09-24): each agent proves the knob by
  // exporting the named symbol; until it does, a capture fails loud.
  claudeSubagents: { frameworks: ["claude"], proof: "claudeSubagentOptions" },
  claudeBackgroundCommand: { frameworks: ["claude"], proof: "backgroundCommandOptions" },
  claudeLimits: { frameworks: ["claude"], proof: "CLAUDE_LIMITS" },
  openaiHandoff: { frameworks: ["openai"], proof: "openaiHandoffAgent" },
  openaiHandoffs: { frameworks: ["openai"], proof: "openaiHandoffAgents" },
  openaiWebSearch: { frameworks: ["openai"], proof: "OPENAI_WEB_SEARCH_TOOL" },
  adkLive: { frameworks: ["adk"], proof: "runAdkLiveCapture" },
  vercelWebSearch: { frameworks: ["vercel"], proof: "VERCEL_WEB_SEARCH_TOOL" },
  vercelProvider: { frameworks: ["vercel"], proof: "VERCEL_PROVIDERS" },
  openaiModelApi: { frameworks: ["openai"], proof: "openaiCaptureModel" },
  piLateTool: { frameworks: ["pi"], proof: "withoutLateTool" },
  piCancel: { frameworks: ["pi"], proof: "isStreamedText" },
};

/**
 * Throws if the scenario sets a KNOB_SUPPORT knob that `framework` does not
 * honor, or that the loaded `agentModule` cannot prove it implements.
 * Exported for unit testing.
 */
/**
 * Throws if an `adkLive` scenario declares `mcpServers` but the loaded Live
 * agent cannot prove it binds them (no ADK_LIVE_TOOLS export): an older agent
 * would run the session with no tools and record a tool-less capture under a
 * tool seed's name. Exported for unit testing.
 */
export function assertLiveToolsHonored(scenario: Scenario, liveAgentModule: object): void {
  if (scenario.adkLive === undefined || (scenario.mcpServers?.length ?? 0) === 0) return;
  if (!("ADK_LIVE_TOOLS" in liveAgentModule)) {
    throw new Error(
      `e2e:capture: scenario "${scenario.name}" sets adkLive with mcpServers, but this tree's Live capture agent does not ` +
        `export ADK_LIVE_TOOLS, so it would run the session without tools. No capture attempted.`,
    );
  }
}

/**
 * Throws if an adk knob is combined with a capture shape whose agent does not
 * apply it. The adk guard reads the three agent modules together, so a proof
 * export in run.ts also satisfies a workflow or Live scenario, whose agent
 * builds its own model request and run config:
 *  - adkStreamingMode sets runAsync's runConfig.streamingMode in run.ts only;
 *    the workflow agent (workflow.ts) and the Live agent (live.ts) would drop it;
 *  - adkOutputKey and adkGoogleSearch are set on run.ts's agent only, and the
 *    search is the agent's one tool;
 *  - adkSafetySettings reaches the model request in run.ts and workflow.ts
 *    (adkGenerateContentConfig), not in live.ts.
 * Exported for unit testing.
 */
export function assertAdkShapeHonors(scenario: Scenario): void {
  const refuse = (knob: string, shape: string): never => {
    throw new Error(
      `e2e:capture: scenario "${scenario.name}" sets ${knob} with ${shape}, but the ${shape} capture agent does not apply ${knob}, ` +
        `so it would be dropped silently. No capture attempted.`,
    );
  };
  if (scenario.adkStreamingMode !== undefined) {
    if (scenario.adkWorkflow !== undefined) refuse("adkStreamingMode", "adkWorkflow");
    if (scenario.adkLive !== undefined) refuse("adkStreamingMode", "adkLive");
  }
  if (scenario.adkGoogleSearch !== undefined) {
    if (scenario.adkWorkflow !== undefined) refuse("adkGoogleSearch", "adkWorkflow");
    if (scenario.adkLive !== undefined) refuse("adkGoogleSearch", "adkLive");
    if (scenario.adkStateScript !== undefined) refuse("adkGoogleSearch", "adkStateScript");
    if ((scenario.mcpServers?.length ?? 0) > 0) refuse("adkGoogleSearch", "mcpServers");
  }
  if (scenario.adkOutputKey !== undefined) {
    if (scenario.adkWorkflow !== undefined) refuse("adkOutputKey", "adkWorkflow");
    if (scenario.adkLive !== undefined) refuse("adkOutputKey", "adkLive");
  }
  if (scenario.adkSafetySettings !== undefined && scenario.adkLive !== undefined) refuse("adkSafetySettings", "adkLive");
  for (const knob of ["adkOutputSchema", "adkContextCache"] as const) {
    if (scenario[knob] === undefined) continue;
    if (scenario.adkWorkflow !== undefined) refuse(knob, "adkWorkflow");
    if (scenario.adkLive !== undefined) refuse(knob, "adkLive");
  }
}

export function assertKnobsHonored(scenario: Scenario, framework: Framework, agentModule: object): void {
  if (scenario.openaiWebSearch !== undefined && (scenario.toolApproval ?? scenario.openaiHandoff ?? scenario.openaiHandoffs) !== undefined) {
    throw new Error(`e2e:capture: scenario "${scenario.name}" sets openaiWebSearch with an approval or a handoff, which the openai capture agent does not combine. No capture attempted.`);
  }
  for (const [knob, support] of Object.entries(KNOB_SUPPORT)) {
    if ((scenario as Record<string, unknown>)[knob] === undefined) continue;
    if (!support.frameworks.includes(framework)) {
      throw new Error(
        `e2e:capture: scenario "${scenario.name}" sets ${knob}, which only the ${support.frameworks.join("/")} ` +
          `capture agent honors (framework="${framework}"). No capture attempted.`,
      );
    }
    const proof = typeof support.proof === "string" ? support.proof : support.proof?.[framework];
    if (proof !== undefined && !(proof in agentModule)) {
      throw new Error(
        `e2e:capture: scenario "${scenario.name}" sets ${knob}, but this tree's ${framework} capture agent does not ` +
          `export ${proof}, so it would silently ignore the knob. Capture on a tree whose agent implements it. ` +
          `No capture attempted.`,
      );
    }
  }
}

/** Resolves { runAgentCapture, createNormalizer } for one framework via a
 *  lazy import — importing capture-cli.ts never requires all three provider
 *  SDKs to be resolvable, only the one actually invoked. Every branch first
 *  checks the scenario's knobs against the loaded agent (assertKnobsHonored).
 *  Exported for unit testing. */
export async function loadFrameworkDeps(
  framework: Framework,
  scenario: Scenario,
): Promise<{
  runAgentCapture: CaptureDeps["runAgentCapture"];
  createNormalizer: () => Normalizer;
  hostCompletion?: boolean;
}> {
  if (framework === "claude") {
    const [agent, { createClaudeNormalizer }] = await Promise.all([
      import("./agents/claude-agent-sdk/run.js"),
      import("@silverprotocol/claude-agent-sdk"),
    ]);
    assertKnobsHonored(scenario, framework, agent);
    // The same fixed id stem replay uses (replay.ts), so a capture that hits the
    // claude facet's fallback id path (a frame with no uuid)
    // replays identically; the facet's default stem is random.
    return { runAgentCapture: agent.runClaudeCapture, createNormalizer: () => createClaudeNormalizer({ ...CARRY_ALL, invokeId: "claude" }) };
  }
  if (framework === "openai") {
    const [agent, { createOpenaiNormalizer }] = await Promise.all([
      import("./agents/openai-agents-sdk/run.js"),
      import("@silverprotocol/openai-agents"),
    ]);
    assertKnobsHonored(scenario, framework, agent);
    // The same fixed id stem replay uses (replay.ts), so a
    // fresh capture's agjson equals its replay; the facet's default stem is
    // random, which a capture hitting a fallback id path would record.
    return { runAgentCapture: agent.runOpenaiCapture, createNormalizer: () => createOpenaiNormalizer({ invokeId: "openai" }) };
  }
  if (framework === "vercel") {
    const [agent, { createVercelNormalizer }] = await Promise.all([
      import("./agents/vercel-ai/run.js"),
      import("@silverprotocol/vercel-ai"),
    ]);
    assertKnobsHonored(scenario, framework, agent);
    const { runVercelCapture } = agent;
    // The same fixed id stem replay uses (replay.ts), so a fresh capture's
    // agjson equals its replay; the facet's default stem is random.
    return { runAgentCapture: runVercelCapture, createNormalizer: () => createVercelNormalizer({ invokeId: "vercel", carryErrorText: true }) };
  }
  if (framework === "pi") {
    const [agent, { createPiNormalizer }] = await Promise.all([import("./agents/pi/run.js"), import("@silverprotocol/pi")]);
    assertKnobsHonored(scenario, framework, agent);
    // The same fixed id stem replay uses (replay.ts); each line carries the
    // run's abort signal beside the event (pi-record.ts).
    return { runAgentCapture: agent.runPiCapture, createNormalizer: () => overPiRecords(createPiNormalizer({ invokeId: "pi", carryErrorText: true, carryCost: true, carrySessionSettings: true, carryDiagnostics: true, carryOriginal: true })) };
  }
  const [adkAgent, workflowAgent, liveAgent, { createAdkNormalizer }] = await Promise.all([
    import("./agents/google-adk/run.js"),
    import("./agents/google-adk/workflow.js"),
    import("./agents/google-adk/live.js"),
    import("@silverprotocol/google-adk"),
  ]);
  // The adk agent modules together prove the knobs (runAdkWorkflowCapture,
  // ADK_STATE_TOOL, runAdkLiveCapture).
  assertKnobsHonored(scenario, framework, { ...adkAgent, ...workflowAgent, ...liveAgent });
  const { runAdkCapture } = adkAgent;
  const { runAdkWorkflowCapture } = workflowAgent;
  const { runAdkLiveCapture } = liveAgent;
  const shape = scenario.adkWorkflow;
  const live = scenario.adkLive;
  if (shape !== undefined && live !== undefined) {
    throw new Error(`e2e:capture: scenario "${scenario.name}" sets both adkWorkflow and adkLive; pick one. No capture attempted.`);
  }
  assertLiveToolsHonored(scenario, liveAgent);
  assertAdkShapeHonors(scenario);
  if (scenario.adkCrossSessionState === true && scenario.adkStateScript === undefined) {
    throw new Error(`e2e:capture: scenario "${scenario.name}" sets adkCrossSessionState without adkStateScript; the cross-session read needs the scripted state writes. No capture attempted.`);
  }
  return {
    runAgentCapture:
      live !== undefined
        ? (input) => runAdkLiveCapture({ ...input, adkLive: live })
        : shape !== undefined
          ? (input) => runAdkWorkflowCapture(input, shape)
          : runAdkCapture,
    // SPEC §8.0 host obligation 4: adk-js has no in-band run terminal, so the
    // capture (the host) records the completion marker after a normal return
    // and feeds it to the facet through its opt-in, as replay.ts does with a
    // recorded marker. Every committed ADK golden replays byte-identically
    // with or without it, so plain re-captures are safe.
    createNormalizer: () => createAdkNormalizer({ invokeId: "adk", hostCompletion: true, carryErrorText: true }),
    hostCompletion: true,
  };
}

/**
 * The session a `resumeFrom` scenario resumes: the `session_id` of the LAST
 * result frame in the named seed's committed claude cassette. claude only
 * (the other agents have no resume input). Exported for unit testing.
 */
export async function resumeSessionFrom(seed: string, framework: Framework, corpusRoot = join(PACKAGE_ROOT, "corpus")): Promise<string> {
  if (framework !== "claude") {
    throw new Error(`e2e:capture: resumeFrom is claude-only (framework="${framework}")`);
  }
  const path = join(corpusRoot, seed, "claude.native.json");
  let native: unknown;
  try {
    native = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new Error(`e2e:capture: resumeFrom "${seed}": no committed cassette at ${path}`);
  }
  const results = (Array.isArray(native) ? native : []).filter(
    (e): e is { type: "result"; session_id: string } =>
      e !== null && typeof e === "object" && e.type === "result" && typeof e.session_id === "string",
  );
  const last = results.at(-1);
  if (last === undefined) throw new Error(`e2e:capture: resumeFrom "${seed}": its cassette has no result frame with a session_id`);
  return last.session_id;
}

/**
 * Where an openai leg-1 capture (toolApproval "interrupt") keeps its RunState:
 * a gitignored capture-time location in this checkout, keyed by seed. NEVER the
 * corpus: the RunState can carry the conversation, tool arguments and response
 * ids, the corpus is public, and replay never needs it (2026-09-24).
 */
export function runStatePath(seed: string, root = join(PACKAGE_ROOT, ".tmp", "capture-state")): string {
  return join(root, seed, "openai.runstate");
}

/**
 * The RunState an openai `resumeFrom` scenario resumes: the one leg 1 saved at
 * capture time (runStatePath). Exported for unit testing.
 */
export async function resumeRunStateFrom(seed: string, root?: string): Promise<string> {
  const path = runStatePath(seed, root);
  try {
    return await readFile(path, "utf8");
  } catch {
    throw new Error(
      `e2e:capture: resumeFrom "${seed}": no saved RunState at ${path}. A leg-1 RunState is kept only in the ` +
        `checkout that captured it (never committed); capture "${seed}" first here.`,
    );
  }
}

/**
 * An openai resume leg must run on leg 1's steer, MCP servers and model, or the
 * rebuilt RunState would meet a different agent. Throws on any difference.
 * Exported for unit testing.
 */
export async function assertSameAsLeg1(
  scenario: Scenario,
  model: string | undefined,
  packageRoot = PACKAGE_ROOT,
): Promise<void> {
  const seed = scenario.resumeFrom!;
  const leg1 = Scenario.parse(JSON.parse(await readFile(join(packageRoot, "scenarios", seed, "scenario.json"), "utf8")));
  const differs: string[] = [];
  if (JSON.stringify(leg1.steer) !== JSON.stringify(scenario.steer)) differs.push("steer");
  if (JSON.stringify(leg1.mcpServers) !== JSON.stringify(scenario.mcpServers)) differs.push("mcpServers");
  let leg1Model: unknown;
  try {
    leg1Model = (JSON.parse(await readFile(join(packageRoot, "corpus", seed, "openai.provenance.json"), "utf8")) as { model?: unknown }).model;
  } catch {
    throw new Error(`e2e:capture: resumeFrom "${seed}": no leg-1 openai.provenance.json to read its model from`);
  }
  if (leg1Model !== model) differs.push(`model (leg 1 ${String(leg1Model)}, this leg ${String(model)})`);
  if (differs.length > 0) {
    throw new Error(`e2e:capture: scenario "${scenario.name}" must match its leg 1 "${seed}": ${differs.join(", ")} differ. No capture attempted.`);
  }
}

/**
 * The real `pnpm e2e:capture <scenario> <framework>` entry point.
 *
 * OPERATOR-GATED: fails fast with a clear message when the framework's
 * provider API key env var is absent — BEFORE reading the scenario file,
 * allocating a port, or booting any mock server.
 */
export async function runCaptureCli(scenarioName: string, framework: Framework): Promise<string> {
  const keyEnvVar = framework === "pi" ? piKeyEnvVar(resolveModel(framework)) : KEY_ENV_VAR[framework];
  const apiKey = process.env[keyEnvVar];
  if (!apiKey) {
    throw new Error(
      `e2e:capture: ${keyEnvVar} is required for framework="${framework}" (OPERATOR-GATED — ` +
        `no live provider call is attempted without it). Set it and re-run.`,
    );
  }

  const scenarioDir = join(PACKAGE_ROOT, "scenarios", scenarioName);
  const scenarioFile = join(scenarioDir, "scenario.json");

  let raw: string;
  try {
    raw = await readFile(scenarioFile, "utf8");
  } catch {
    throw new Error(`e2e:capture: scenario not found: ${scenarioFile}`);
  }
  const scenario = Scenario.parse(JSON.parse(raw));
  let runKey = apiKey;
  const [knob, provider] = scenario.vercelProvider !== undefined ? ["vercelProvider", scenario.vercelProvider] as const : ["openaiModelApi", scenario.openaiModelApi] as const;
  if (provider !== undefined) {
    if (!process.env["CAPTURE_MODEL"]) {
      throw new Error(`e2e:capture: scenario "${scenario.name}" sets ${knob}, so it needs an explicit CAPTURE_MODEL. No capture attempted.`);
    }
    const providerKey = PROVIDER_KEY_ENV_VAR[provider];
    runKey = process.env[providerKey] ?? "";
    if (runKey === "") throw new Error(`e2e:capture: ${providerKey} is required for ${knob} "${provider}". No capture attempted.`);
  }

  // Before a framework is loaded: some keep the `fetch` that they find.
  const restore = refuseRedirects();
  try {
    return await captureWith(scenario, framework, runKey);
  } finally {
    restore();
  }
}

/** What a claude capture may cost, in dollars: its CLI is a process of its own, so the relay holds the key and the limit. */
function agreedDollars(): number {
  const dollars = Number(process.env["CAPTURE_DOLLARS"]);
  if (!(dollars > 0)) throw new Error("e2e:capture: CAPTURE_DOLLARS is required for a claude capture: the sum that was agreed. No capture attempted.");
  return dollars;
}

/**
 * Where a capture is written: the corpus, which is public, but for a run with a web search. Its pages are other people's, so
 * it goes to a folder that git ignores. Into the corpus go only its shape, order, ids and counts, with invented pages, queries
 * and answer, a `kind` of "capture-invented" and a `note` that says so (FIXTURES.md).
 */
export function captureDir(scenario: Scenario): string {
  const searches = scenario.openaiWebSearch === true || scenario.vercelWebSearch === true || scenario.adkGoogleSearch === true;
  return searches ? join(PACKAGE_ROOT, ".tmp", "capture-private", scenario.name) : join(PACKAGE_ROOT, "corpus", scenario.name);
}

async function captureWith(scenario: Scenario, framework: Framework, runKey: string): Promise<string> {
  const dollars = framework === "claude" ? agreedDollars() : undefined;
  if (framework === "claude" && !("modelEnv" in (await import("./agents/claude-agent-sdk/run.js")))) {
    throw new Error("e2e:capture: this tree's claude capture agent does not export modelEnv, so it can't go through the relay. No capture attempted.");
  }
  const ports = await Promise.all(scenario.mcpServers.map(() => freePort()));
  const { runAgentCapture, createNormalizer, hostCompletion } = await loadFrameworkDeps(framework, scenario);
  const deps: CaptureDeps = {
    runAgentCapture,
    serveMock,
    createNormalizer,
    census,
    ...(hostCompletion === true ? { hostCompletion } : {}),
  };

  const sdkVersion = await resolveSdkVersion(framework);
  const model = resolveModel(framework);
  const outDir = captureDir(scenario);
  const openaiResume = framework === "openai" && scenario.resumeFrom !== undefined;
  const resumeSessionId =
    scenario.resumeFrom !== undefined && !openaiResume ? await resumeSessionFrom(scenario.resumeFrom, framework) : undefined;
  let resumeRunState: string | undefined;
  if (openaiResume) {
    await assertSameAsLeg1(scenario, model);
    resumeRunState = await resumeRunStateFrom(scenario.resumeFrom!);
  }
  // Leg 1: keep the RunState in memory; it is saved only once the capture succeeded.
  let runState: string | undefined;
  const onRunState = scenario.toolApproval === "interrupt" ? (s: string) => void (runState = s) : undefined;

  const relay = dollars === undefined ? undefined : await startRelayProxy({ key: runKey, dollars });
  const { outDir: written } = await runCaptureAndWrite(
    scenario,
    deps,
    {
      ports,
      framework,
      apiKey: relay === undefined ? runKey : "held-by-the-relay",
      ...(relay !== undefined ? { modelProxy: { url: relay.url, caFile: relay.caFile } } : {}),
      model,
      ...(resumeSessionId !== undefined ? { resumeSessionId } : {}),
      ...(resumeRunState !== undefined ? { resumeRunState } : {}),
      ...(onRunState !== undefined ? { onRunState } : {}),
    },
    outDir,
    { sdkVersion, model },
  ).finally(() => relay?.close());
  if (relay !== undefined && relay.refused().length > 0) console.warn(`e2e:capture: the relay did not pass on: ${[...new Set(relay.refused())].join(" ")}`);

  if (onRunState !== undefined) {
    if (runState === undefined) throw new Error(`e2e:capture: "${scenario.name}" is a toolApproval "interrupt" leg but no RunState was reported`);
    const path = runStatePath(scenario.name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, runState, "utf8");
  }

  return written;
}
