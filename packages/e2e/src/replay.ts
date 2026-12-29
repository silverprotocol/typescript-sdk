/**
 * replay.ts — the KEYLESS replay CI gate for the AgJSON E2E conformance harness.
 *
 * Loads a committed native cassette (`corpus/<scn>/<framework>.native.json`, a raw
 * event stream as JsonValue[]), runs it through the REAL facet normalizer for the
 * given framework (`createClaudeNormalizer` or `createOpenaiNormalizer` — push each
 * event, then flush), and runs the value `census` against the produced AgJSON,
 * loading the three committed guard JSONs:
 *   - `transforms.json`             — `{ "<source norm-path>": "<target norm-path>" }`
 *   - `known-acceptable-drops.json` — `{ path, reason, reviewed, frameworks? }[]`
 *   - `field-registry.json`         — `string[]` (unchanged)
 * and threading the inferred/explicit `framework` through to `census` so
 * framework-scoped allowlist entries filter correctly.
 *
 * ★ HONEST FRAMING — what this gate IS and IS NOT ★
 *
 * The seed cassettes under `corpus/` are NOT captured live bytes. The Claude seeds
 * are HAND-AUTHORED `SDKMessage` shapes; the OpenAI seed is a REAL capture from the
 * `@openai/agents` runtime (trimmed to the minimal text-tool-turn scenario). Because
 * the seeds are written to the same shape the facet reads, this replay gate is a
 * MACHINERY + SNAPSHOT self-consistency gate:
 *
 *   - it proves the pipeline RUNS end-to-end (native → normalizer → AgEvent[]),
 *   - it LOCKS the produced AgJSON shape (snapshot/regression), and
 *   - it GUARDS against drift in the census triage (drops / newFields stay empty).
 *
 * It is NOT a real-lossiness gate: by construction it surfaces ~zero drops, since
 * the seeds carry no value-bearing native field outside the facet's read-set
 * except the deliberately-guarded result-metadata + App-spec/cache surfaces. The
 * REAL lossiness hunt is the operator's LIVE capture (real provider bytes
 * against `transforms.json` / `known-acceptable-drops.json`), which can surface
 * genuine drops this deterministic keyless gate cannot.
 */
import { CARRY_ALL } from "./carry-all.js";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonValue } from "@silverprotocol/core";
import { toWire } from "@silverprotocol/core";
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";
import { createPiNormalizer } from "@silverprotocol/pi";
import { censusView } from "./census-view.js";
import { overPiRecords } from "./pi-record.js";
import {
  census,
  type CensusReport,
  type Framework,
  type ReviewedShape,
  type AllowlistReview,
  type CensusInput,
} from "./census.js";

// Re-export: Framework is a census-domain concept (guard-scoping) but
// replay.ts is its historical + primary public entry point (inferFramework,
// replayCassette's `framework` param).
export type { Framework };

// ─── locating the guard JSONs (package root, alongside corpus/) ──────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
/** Package root = one level up from src/. */
const PACKAGE_ROOT = join(__dirname, "..");

const TRANSFORMS_PATH = join(PACKAGE_ROOT, "transforms.json");
const ALLOWLIST_PATH = join(PACKAGE_ROOT, "known-acceptable-drops.json");
const REGISTRY_PATH = join(PACKAGE_ROOT, "field-registry.json");

// ─── public result type ──────────────────────────────────────────────────────

export interface ReplayResult {
  /** The AgEvent stream the normalizer produced, materialized as JsonValue[]. */
  agjson: JsonValue[];
  /** The census lossiness report for this cassette against the guard JSONs. */
  report: CensusReport;
  /** True when the cassette ends with the recorded host-completion marker (see below). */
  hostCompleted: boolean;
}

// ─── the recorded host-completion marker (draft.4 §8.0 host obligation 4) ──

/**
 * A capture harness MAY append ONE line `{"type": HOST_COMPLETE_MARKER}` as the
 * LAST element of a native cassette, and only after the framework run returned
 * normally (never after a cancel, an abort signal or a thrown error). It records
 * what only the host knows: that the run ended cleanly (adk-js writes no in-band
 * completion marker). It is harness data, not framework wire, so replay strips
 * it before driving the normalizer and before the census, and reports
 * `hostCompleted`. For the google-adk facet a marker opts in to its
 * `hostCompletion` option (§8.0 host obligation 4) and is fed to it after the
 * natives. An ADK golden whose run ends on an IN-BAND close replays
 * byte-identically with or without the marker, because the facet's stashed
 * close lands at the same seq. A run with NO in-band terminal does not: a
 * completed Workflow (corpus/workflow-complete-gemini38) closes success only
 * with the marker and flushes turn.abort without it (adk-pause.test.ts pins
 * both cases, MARKER_CLOSES).
 */
export const HOST_COMPLETE_MARKER = "__host_complete__";

/** Splits a trailing host-completion marker off a native cassette. Only the LAST element counts. */
export function splitHostCompleteMarker(native: JsonValue[]): { native: JsonValue[]; hostCompleted: boolean } {
  const last = native[native.length - 1];
  const isMarker =
    last !== null &&
    typeof last === "object" &&
    !Array.isArray(last) &&
    last["type"] === HOST_COMPLETE_MARKER &&
    Object.keys(last).length === 1;
  return isMarker ? { native: native.slice(0, -1), hostCompleted: true } : { native, hostCompleted: false };
}

// ─── JSON loaders (typed, no `as any` / `Record<string, unknown>`) ────────────

/** Read + parse a JSON file into a `JsonValue` (the genuine deserialization boundary). */
async function readJsonValue(path: string): Promise<JsonValue> {
  const raw = await readFile(path, "utf8");
  return JSON.parse(raw) as JsonValue;
}

/** Read a JSON file that must be a `JsonValue[]` (the native cassette / agjson). */
async function readJsonArray(path: string): Promise<JsonValue[]> {
  const value = await readJsonValue(path);
  if (!Array.isArray(value)) {
    throw new Error(`replay: expected a JSON array at ${path}`);
  }
  return value;
}

/** Read a JSON file that must be a sorted array of strings (the field registry). */
async function readStringArray(path: string): Promise<string[]> {
  const value = await readJsonValue(path);
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new Error(`replay: expected a JSON array of strings at ${path}`);
  }
  return value as string[];
}

/** Read the transforms guard: a JSON object mapping source norm-path → target
 *  norm-path, or to a non-empty ANY-OF array of target norm-paths (census
 *  Rule 1 — a non-null source asserts a leaf exists at a target norm-path in
 *  the agjson). */
async function readTransforms(path: string): Promise<Map<string, string | readonly string[]>> {
  const value = await readJsonValue(path);
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`replay: expected a JSON object at ${path}`);
  }
  const out = new Map<string, string | readonly string[]>();
  for (const [source, target] of Object.entries(value)) {
    if (typeof target === "string") {
      out.set(source, target);
    } else if (
      Array.isArray(target) &&
      target.length > 0 &&
      target.every((t): t is string => typeof t === "string")
    ) {
      out.set(source, target);
    } else {
      throw new Error(
        `replay: transforms entry "${source}" must map to a string target or a non-empty array of string targets at ${path}`,
      );
    }
  }
  return out;
}

const REVIEWED_SHAPES: readonly string[] = ["null-only", "any"] satisfies ReviewedShape[];
const FRAMEWORKS: readonly string[] = ["claude", "openai", "adk", "vercel", "pi"] satisfies Framework[];

/** Type-predicate guard (no cast on the value) — narrows a parsed JsonValue to
 *  the literal `ReviewedShape` union by membership in `REVIEWED_SHAPES`. */
function isReviewedShape(v: JsonValue | undefined): v is ReviewedShape {
  return typeof v === "string" && REVIEWED_SHAPES.includes(v);
}

/** Type-predicate guard (no cast on the value) — narrows a parsed JsonValue to
 *  the literal `Framework` union by membership in `FRAMEWORKS`. */
function isFramework(v: JsonValue | undefined): v is Framework {
  return typeof v === "string" && FRAMEWORKS.includes(v);
}

/** One `{ path, reason, reviewed, frameworks? }` record in the
 *  known-acceptable-drops allowlist. */
export interface AllowlistEntry {
  path: string;
  reason: string;
  reviewed: ReviewedShape;
  frameworks?: Framework[];
}

/** Read the allowlist file: a sorted array of `{ path, reason, reviewed,
 *  frameworks? }` records, and build the norm-path → AllowlistReview map
 *  census consumes directly. */
async function readAllowlist(
  path: string,
): Promise<{ entries: AllowlistEntry[]; byPath: Map<string, AllowlistReview> }> {
  const value = await readJsonValue(path);
  if (!Array.isArray(value)) {
    throw new Error(`replay: expected a JSON array at ${path}`);
  }
  const entries: AllowlistEntry[] = [];
  const byPath = new Map<string, AllowlistReview>();
  for (const entry of value) {
    if (
      entry === null ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      typeof entry.path !== "string" ||
      typeof entry.reason !== "string" ||
      !isReviewedShape(entry.reviewed)
    ) {
      throw new Error(`replay: malformed allowlist entry at ${path}`);
    }
    const reviewed = entry.reviewed;
    let frameworks: Framework[] | undefined;
    if (entry.frameworks !== undefined) {
      if (!Array.isArray(entry.frameworks) || !entry.frameworks.every(isFramework)) {
        throw new Error(`replay: malformed allowlist entry frameworks at ${path} (path="${entry.path}")`);
      }
      frameworks = entry.frameworks;
    }
    entries.push({
      path: entry.path,
      reason: entry.reason,
      reviewed,
      ...(frameworks !== undefined ? { frameworks } : {}),
    });
    byPath.set(entry.path, { reviewed, ...(frameworks !== undefined ? { frameworks } : {}) });
  }
  return { entries, byPath };
}

// ─── framework selector ────────────────────────────────────────────────────────

/**
 * Infer the framework from a cassette filename (e.g. `claude.native.json` →
 * `"claude"`, `openai.native.json` → `"openai"`, `adk.native.json` → `"adk"`).
 * Falls back to `"claude"` so existing callers that do NOT pass a framework
 * remain forward-compatible.
 */
export function inferFramework(nativePath: string): Framework {
  const base = nativePath.split("/").pop() ?? "";
  if (base.startsWith("openai.")) return "openai";
  if (base.startsWith("adk.")) return "adk";
  if (base.startsWith("vercel.")) return "vercel";
  if (base.startsWith("pi.")) return "pi";
  return "claude";
}

// ─── the replay primitive ──────────────────────────────────────────────────────

/**
 * Replay one native cassette through the real facet normalizer + census.
 *
 * The framework is inferred from the filename (`claude.*` → Claude,
 * `openai.*` → OpenAI). Pass an explicit `framework` to override.
 *
 * @param nativePath  Absolute path to a `<framework>.native.json`.
 * @param framework   Optional override; inferred from filename when omitted.
 * @returns The produced AgJSON event stream + the census report.
 */
export async function replayCassette(
  nativePath: string,
  framework?: Framework,
): Promise<ReplayResult> {
  return replayNatives(await readJsonArray(nativePath), framework ?? inferFramework(nativePath));
}

/** The three triage files, as the census takes them. */
export async function loadTriage(): Promise<Pick<CensusInput, "transforms" | "allowlist" | "registry">> {
  const [transforms, allowlist, registry] = await Promise.all([
    readTransforms(TRANSFORMS_PATH),
    readAllowlist(ALLOWLIST_PATH),
    readStringArray(REGISTRY_PATH),
  ]);
  return { transforms, allowlist: allowlist.byPath, registry: new Set(registry) };
}

/**
 * The replay core over an in-memory native array (what `replayCassette` runs
 * after reading the file). A trailing host-completion marker is split off
 * first; see {@link HOST_COMPLETE_MARKER}.
 */
export async function replayNatives(recorded: JsonValue[], fw: Framework, opts: { threadId?: string } = {}): Promise<ReplayResult> {
  const { native, hostCompleted } = splitHostCompleteMarker(recorded);

  // ── Drive the real facet normalizer: push each event, then flush. ──────────
  // vercel mints a random id stem per normalizer (its wire has no early id);
  // replay pins it to "vercel", which reproduces the committed goldens'
  // `turn_vercel_<n>` ids byte-for-byte. Each cassette is its own fold, so
  // the fixed stem cannot collide. openai mints a random stem for its fallback
  // and handoff turn ids the same way (unique across invokes); replay pins it to "openai", so a
  // fallback turn reproduces the earlier `turn_openai_<n>` byte-for-byte.
  const normalizer =
    fw === "openai"
      ? createOpenaiNormalizer({ invokeId: "openai" })
      : fw === "adk"
        ? // A recorded host-completion marker opts the google-adk facet into
          // SPEC §8.0 host obligation 4 and is fed to it after the natives
          // (below): its own opt-in, as HOST_COMPLETE_MARKER's doc promises.
          createAdkNormalizer({ invokeId: "adk", carryErrorText: true, ...(hostCompleted ? { hostCompletion: true } : {}) })
        : fw === "vercel"
          ? createVercelNormalizer({ invokeId: "vercel", carryErrorText: true })
          : fw === "pi"
            ? overPiRecords(createPiNormalizer({ invokeId: "pi", carryErrorText: true, carryCost: true, carrySessionSettings: true, carryDiagnostics: true, carryOriginal: true })) // the census counts what can be carried
          : // `opts.threadId` pins one thread across the invokes of a pair (c20:
            // a deferred call and its forked resume carry different session
            // ids, so without it each invoke folds on its own thread).
            createClaudeNormalizer({ ...CARRY_ALL, invokeId: "claude", ...(opts.threadId !== undefined ? { threadId: opts.threadId } : {}) });
  const agjson: JsonValue[] = [];
  for (const event of native) {
    for (const e of normalizer.push(event)) {
      // Wire projection — toWire materializes the AgEvent as
      // plain JsonValue, exactly as the wire delivers it.
      agjson.push(toWire(e));
    }
  }
  if (hostCompleted && fw === "adk") {
    for (const e of normalizer.push({ type: HOST_COMPLETE_MARKER })) agjson.push(toWire(e));
  }
  for (const e of normalizer.flush()) {
    agjson.push(toWire(e));
  }

  const report = census({ native: censusView(fw, native), agjson, ...(await loadTriage()), framework: fw });

  return { agjson, report, hostCompleted };
}
