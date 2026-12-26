/**
 * ADK in-band invocation errors (spec §8.0 item 35) over the engine-built
 * streams in e2e/fixtures/adk-error: runs of the real @google/adk runners over
 * its Gemini model class with the transport replaced. Each run is folded with
 * one normalizer per invoke, bare and with the host-completion event; a run
 * that threw is fed its thrown error (the run's sidecar) as the host-terminal
 * event instead. Two adk-pause credential runs are fed a host-terminal event
 * after their pause.
 *
 * The streams are those the generator writes at the @google/adk version
 * packages/e2e pins (2.7.0). The adk-error runs whose 2.6.0 or 2.5.0 streams
 * differ are kept in e2e/fixtures/adk-error-2.6.0 and adk-error-2.5.0 and
 * folded too, each against its own version's expectations. To 2.5.0 ADK ran a
 * further model step after a signalled pause or an in-band error ending a step
 * with tool calls; from 2.6.0 it does not. To 2.6.0 a Gemini rate-limit error
 * has the code "429"; at 2.7.0 it has UNKNOWN_ERROR, and an SSE run whose
 * stream throws after a tool call yields only the error: the call never runs.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgEvent, JsonValue, Reducer } from "@silverprotocol/core";
import { ADK_HOST_COMPLETE_TYPE, ADK_HOST_ERROR_TYPE, createAdkNormalizer } from "./index.js";

const FIXTURES = join(import.meta.dirname, "..", "..", "e2e", "fixtures");
const TERMINAL = new Set(["turn.done", "turn.error", "turn.abort"]);

type Native = { readonly [k: string]: JsonValue };
type HostError = { code: string; message: string; usage?: JsonValue };

/** Per leg, in both modes: the error events' codes, in order, and the invocation's close. */
interface Expected {
  errors: string[];
  /** The SSE mode's error codes, where they differ from the default mode's. */
  sseErrors?: string[];
  close: { paused: boolean; code: string };
  /** Without the host-completion event, an answer closes a first turn as
   *  success before the invocation meets its first in-band error. */
  earlyClose?: true;
}
/** The expectations at the version packages/e2e pins. */
const LEGS: Record<string, Expected> = {
  "bare-block-then-streamed-block": { errors: ["SAFETY", "SAFETY"], close: { paused: false, code: "SAFETY" } },
  "block-usage-later": { errors: ["SAFETY"], close: { paused: false, code: "SAFETY" } },
  "block-usage-on-finish": { errors: ["SAFETY"], close: { paused: false, code: "SAFETY" } },
  "chrome-loop-error-each-iteration": { errors: ["NotSupportedError", "NotSupportedError"], close: { paused: false, code: "NotSupportedError" } },
  "confirmation-pause-then-interactions-failed": { errors: ["INTERNAL"], close: { paused: true, code: "INTERNAL" } },
  "credential-pause-stream-throw-then-rerun": { errors: ["UNKNOWN_ERROR"], close: { paused: false, code: "UNKNOWN_ERROR" } },
  "credential-step-tool-throw-then-rerun": { errors: ["UNKNOWN_ERROR"], close: { paused: false, code: "UNKNOWN_ERROR" } },
  "interactions-loop-failed-each-iteration": { errors: ["INTERNAL", "INTERNAL"], close: { paused: false, code: "INTERNAL" } },
  "live-socket-error-after-text": { errors: [], close: { paused: false, code: "Error" } },
  "live-socket-error-before-output": { errors: [], close: { paused: false, code: "Error" } },
  "lone-429": { errors: ["UNKNOWN_ERROR"], close: { paused: false, code: "UNKNOWN_ERROR" } },
  "loop-identical-block": { errors: ["SAFETY", "SAFETY"], close: { paused: false, code: "SAFETY" } },
  "loop-reply-then-relay-block": { errors: ["SAFETY", "SAFETY"], close: { paused: false, code: "SAFETY" }, earlyClose: true },
  "node-tool-retry": { errors: ["UNKNOWN_ERROR"], close: { paused: false, code: "UNKNOWN_ERROR" } },
  "parallel-agent-one-error-a-first": { errors: ["SAFETY"], close: { paused: false, code: "SAFETY" } },
  "parallel-agent-one-error-b-first": { errors: ["SAFETY"], close: { paused: false, code: "SAFETY" } },
  "parallel-agent-two-errors-a-first": { errors: ["SAFETY", "RECITATION"], close: { paused: false, code: "SAFETY" } },
  "parallel-agent-two-errors-b-first": { errors: ["RECITATION", "SAFETY"], close: { paused: false, code: "RECITATION" } },
  "parallel-workflow-one-block-a-first": { errors: ["SAFETY"], close: { paused: false, code: "NodeReportedError" } },
  "parallel-workflow-one-block-b-first": { errors: ["SAFETY"], close: { paused: false, code: "NodeReportedError" } },
  // In SSE the relay's closing event repeats the aggregate's error, and is
  // recognised as that repeat: one error in either mode.
  "prompt-feedback-only-no-usage": { errors: ["SAFETY"], close: { paused: false, code: "SAFETY" } },
  "prompt-feedback-only-usage": { errors: ["SAFETY"], close: { paused: false, code: "SAFETY" } },
  "relay-block-on-text-chunk": { errors: ["SAFETY"], close: { paused: false, code: "SAFETY" } },
  "relay-text-then-block": { errors: ["SAFETY"], close: { paused: false, code: "SAFETY" } },
  "relay-then-reply-loop-block-no-text-no-usage": { errors: ["SAFETY", "SAFETY"], close: { paused: false, code: "SAFETY" } },
  "relay-then-reply-loop-block-no-text-usage": { errors: ["SAFETY", "SAFETY"], close: { paused: false, code: "SAFETY" } },
  "request-input-tool-throw-then-429": { errors: ["UNKNOWN_ERROR"], close: { paused: false, code: "UNKNOWN_ERROR" } },
  "sequential-429-then-answer": { errors: ["UNKNOWN_ERROR"], close: { paused: false, code: "UNKNOWN_ERROR" } },
  "sequential-429-then-credential": { errors: ["UNKNOWN_ERROR"], close: { paused: true, code: "UNKNOWN_ERROR" } },
  "sequential-429-then-request-input": { errors: ["UNKNOWN_ERROR"], close: { paused: true, code: "UNKNOWN_ERROR" } },
  "sequential-429-then-two-answers": { errors: ["UNKNOWN_ERROR"], close: { paused: false, code: "UNKNOWN_ERROR" } },
  "sequential-answer-then-429": { errors: ["UNKNOWN_ERROR"], close: { paused: false, code: "UNKNOWN_ERROR" }, earlyClose: true },
  "sequential-credential-pause-then-429": { errors: ["UNKNOWN_ERROR"], close: { paused: true, code: "UNKNOWN_ERROR" } },
  "text-then-block-no-usage": { errors: ["SAFETY"], close: { paused: false, code: "SAFETY" } },
  "workflow-node-error-unrecovered": { errors: ["SAFETY"], close: { paused: false, code: "NodeReportedError" } },
  "workflow-node-retry": { errors: ["SAFETY", "SAFETY"], close: { paused: false, code: "SAFETY" } },
  // The run throws after both blocks; the thrown error is fed as the host-terminal event.
  "workflow-runnode-same-agent-twice-blocked": { errors: ["SAFETY", "SAFETY"], close: { paused: false, code: "DynamicNodeFailError" } },
};
/** The expectations for the kept @google/adk 2.6.0 streams, where they differ from 2.7.0's: a rate-limit error's code,
 *  and a stream that throws after a credential call, which first ran the call and signalled its pause. */
const LEGS_260: Record<string, Expected> = {
  ...LEGS,
  "lone-429": { errors: ["429"], close: { paused: false, code: "429" } },
  "node-tool-retry": { errors: ["429"], close: { paused: false, code: "429" } },
  "sequential-429-then-answer": { errors: ["429"], close: { paused: false, code: "429" } },
  "sequential-429-then-credential": { errors: ["429"], close: { paused: true, code: "429" } },
  "sequential-429-then-request-input": { errors: ["429"], close: { paused: true, code: "429" } },
  "sequential-429-then-two-answers": { errors: ["429"], close: { paused: false, code: "429" } },
  "sequential-answer-then-429": { errors: ["429"], close: { paused: false, code: "429" }, earlyClose: true },
  "sequential-credential-pause-then-429": { errors: ["429"], close: { paused: true, code: "429" } },
  "credential-pause-stream-throw-then-rerun": { errors: ["429"], close: { paused: true, code: "429" } },
};
/** The expectations for the kept @google/adk 2.5.0 streams, where they differ from 2.6.0's: the credential pause's
 *  usage report was followed by a further model step that met a rate-limit error, and the request-input step's tool
 *  error was followed by a further model step that met one. */
const LEGS_250: Record<string, Expected> = {
  ...LEGS_260,
  "credential-pause-usage-report-then-429": { errors: ["429"], close: { paused: true, code: "429" } },
  "request-input-tool-throw-then-429": { errors: ["UNKNOWN_ERROR", "429"], close: { paused: false, code: "UNKNOWN_ERROR" } },
};
/** The adk-pause runs fed a host-terminal event after their signalled pause. */
const PAUSE_THEN_HOST_ERROR = ["plain-credential", "after-pause-sse-credential"];
const THROWN_AFTER_PAUSE: HostError = { code: "UNAVAILABLE", message: "The run failed after the pause." };
/** The same thrown error, reporting usage of its own (work the stream did not report). */
const THROWN_AFTER_PAUSE_WITH_USAGE: HostError = { ...THROWN_AFTER_PAUSE, usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } };

function isNative(v: JsonValue): v is Native {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function readNatives(path: string): Native[] {
  const parsed = JsonValue.parse(JSON.parse(readFileSync(path, "utf8")));
  if (!Array.isArray(parsed)) throw new Error(`${path}: not an array`);
  return parsed.filter(isNative);
}
function thrownOf(path: string): HostError | undefined {
  const sidecar = path.replace(/\.native\.json$/, ".sidecar.json");
  if (!existsSync(sidecar)) return undefined;
  const parsed = JsonValue.parse(JSON.parse(readFileSync(sidecar, "utf8")));
  const thrown = isNative(parsed) ? parsed["thrown"] : undefined;
  if (thrown === undefined || !isNative(thrown)) return undefined;
  const name = thrown["name"];
  const message = thrown["message"];
  return typeof name === "string" && typeof message === "string" ? { code: name, message } : undefined;
}

interface Run {
  file: string;
  leg: string;
  /** The @google/adk version the stream was generated at. */
  version: "2.5.0" | "2.6.0" | "2.7.0";
  host: boolean;
  natives: Native[];
  hostError: HostError | undefined;
  perNative: AgEvent[][];
  flushed: AgEvent[];
  all: AgEvent[];
}
function fold(file: string, leg: string, natives: Native[], host: boolean, hostError: HostError | undefined, invokeId = "adk", version: Run["version"] = "2.7.0"): Run {
  const n = createAdkNormalizer({ invokeId, ...(host ? { hostCompletion: true } : {}) });
  const perNative = natives.map((e) => n.push(e));
  const tail = hostError !== undefined ? n.push({ type: ADK_HOST_ERROR_TYPE, ...hostError }) : host ? n.push({ type: ADK_HOST_COMPLETE_TYPE }) : [];
  const flushed = n.flush();
  return { file, leg, version, host, natives, hostError, perNative, flushed, all: [...perNative.flat(), ...tail, ...flushed] };
}

const allErrorFixtureRuns: Run[] = readdirSync(join(FIXTURES, "adk-error"))
  .filter((f) => f.endsWith(".native.json"))
  .sort()
  .flatMap((f) => {
    const path = join(FIXTURES, "adk-error", f);
    const leg = f.replace(/\.(none|sse|progressive|live)\.native\.json$/, "");
    const natives = readNatives(path);
    const thrown = thrownOf(path);
    return [false, true].map((host) => fold(f, leg, natives, host, thrown));
  });
/** The kept adk-error streams of an earlier @google/adk version (`<leg>.<mode>.<version>.native.json`). */
const KEPT_250 = join(FIXTURES, "adk-error-2.5.0");
const KEPT_260 = join(FIXTURES, "adk-error-2.6.0");
const keptRunsOf = (dir: string, version: Run["version"]): Run[] =>
  readdirSync(dir)
    .filter((f) => f.endsWith(`.${version}.native.json`))
    .sort()
    .flatMap((f) => {
      const path = join(dir, f);
      const leg = f.slice(0, -`.${version}.native.json`.length).replace(/\.(none|sse|progressive|live)$/, "");
      const natives = readNatives(path);
      const thrown = thrownOf(path);
      return [false, true].map((host) => fold(f, leg, natives, host, thrown, "adk", version));
    });
const kept250Runs: Run[] = keptRunsOf(KEPT_250, "2.5.0");
const kept260Runs: Run[] = keptRunsOf(KEPT_260, "2.6.0");
/** A run's expectation, by the version its stream was generated at. */
const LEGS_BY_VERSION: Record<Run["version"], Record<string, Expected>> = { "2.5.0": LEGS_250, "2.6.0": LEGS_260, "2.7.0": LEGS };
const expectOf = (r: Run): Expected | undefined => LEGS_BY_VERSION[r.version][r.leg];
/** The engine-built adk-error run that meets an in-band error after a signalled pause (at 2.5.0; from 2.6.0 the
 *  agent stops at its pause), fed a host-terminal event at the end. */
const PAUSE_ERROR_THEN_HOST_ERROR = ["credential-pause-usage-report-then-429"];
const pauseRunsOf = (dir: string, suffix: string, version: Run["version"]): Run[] =>
  PAUSE_ERROR_THEN_HOST_ERROR.flatMap((leg) =>
    readdirSync(dir)
      .filter((f) => f.startsWith(`${leg}.`) && f.endsWith(suffix))
      .sort()
      .flatMap((f) => {
        const natives = readNatives(join(dir, f));
        return [false, true].map((host) => fold(f, leg, natives, host, THROWN_AFTER_PAUSE_WITH_USAGE, "adk", version));
      }),
  );
const pauseErrorRuns: Run[] = pauseRunsOf(KEPT_250, ".2.5.0.native.json", "2.5.0");
/** The same leg from 2.6.0: the signalled pause ends the run (at 2.6.0 with a usage report after it), with no in-band error. */
const pauseStopRuns: Run[] = [...pauseRunsOf(KEPT_260, ".2.6.0.native.json", "2.6.0"), ...pauseRunsOf(join(FIXTURES, "adk-error"), ".native.json", "2.7.0")];
const pauseRuns: Run[] = [
  ...PAUSE_THEN_HOST_ERROR.flatMap((leg) => {
    const f = `${leg}.native.json`;
    const natives = readNatives(join(FIXTURES, "adk-pause", f));
    return [false, true].map((host) => fold(f, leg, natives, host, THROWN_AFTER_PAUSE));
  }),
  ...pauseStopRuns,
];
const label = (r: Run) => `${r.file} ${r.host ? "host completion" : "bare"}`;
/** The runs that meet an invocation error, at every version. */
const errorRunsAll = (): Run[] => [...errorRuns, ...kept260Runs.filter(meetsInvocationError), ...kept250Runs.filter(meetsInvocationError)];

const inBand = (e: Native): HostError | undefined => {
  const code = e["errorCode"];
  const message = e["errorMessage"];
  return typeof code === "string" && typeof message === "string" ? { code, message } : undefined;
};
/** Whether a run meets an invocation error: an in-band one in its natives, or
 *  a thrown one its sidecar feeds as the host-terminal event. */
const meetsInvocationError = (r: Run): boolean => r.hostError !== undefined || r.natives.some((e) => inBand(e) !== undefined);
const errorRuns: Run[] = allErrorFixtureRuns.filter(meetsInvocationError);
/** ADK's SSE prompt-feedback runs: in that mode ADK drops the prompt block, so
 *  the run reaches the normalizer as a usage-only final or as nothing. From
 *  2.6.0 also the credential pause that ends the run. */
const noErrorRuns: Run[] = allErrorFixtureRuns.filter((r) => !meetsInvocationError(r));
/** A turn.done's outcome type and paused asks, read without narrowing the event union. */
const outcomeType = (e: AgEvent): unknown => {
  const o: unknown = Reflect.get(e, "outcome");
  return typeof o === "object" && o !== null ? Reflect.get(o, "type") : undefined;
};
const outcomeAsks = (e: AgEvent): unknown => {
  const o: unknown = Reflect.get(e, "outcome");
  return typeof o === "object" && o !== null ? Reflect.get(o, "asks") : undefined;
};
const sourceOf = (e: Native): string => {
  const nodeInfo = e["nodeInfo"];
  const path = nodeInfo !== undefined && isNative(nodeInfo) ? nodeInfo["path"] : undefined;
  return JSON.stringify([e["author"] ?? null, e["branch"] ?? null, path ?? null]);
};
const numberAt = (u: JsonValue | undefined, k: string): number => {
  const v = u !== undefined && isNative(u) ? u[k] : undefined;
  return typeof v === "number" ? v : 0;
};

/**
 * Spec §10 item 60's usage: the field-wise sum of the invocation's non-partial
 * usage reports, with an aggregate that repeats an in-band error (a
 * partial:false event carrying the errorCode and errorMessage of the previous
 * event of its source, which did not carry partial:false) counted once with
 * the event it repeats, from the later of the two reports, and a relayed
 * closing event that repeats an earlier in-band error of its source (it
 * carries turnComplete and an a2a:request entry, and the same a2a:task_id,
 * code, message and usage report) not counted again.
 */
function expectedUsage(natives: Native[]): { inputTokens: number; outputTokens: number } {
  const counted: Array<JsonValue | undefined> = [];
  const previous = new Map<string, { partialFalse: boolean; error: HostError | undefined; slot: number | undefined; usage: JsonValue | undefined }>();
  const relayed: Array<{ source: string; taskId: string; code: string; message: string; usage: string }> = [];
  for (const e of natives) {
    const source = sourceOf(e);
    const prev = previous.get(source);
    const error = inBand(e);
    const usage = e["usageMetadata"];
    const meta = e["customMetadata"];
    const taskIdRaw = meta !== undefined && isNative(meta) ? meta["a2a:task_id"] : undefined;
    const taskId = typeof taskIdRaw === "string" ? taskIdRaw : undefined;
    const usageKey = JSON.stringify(usage ?? null);
    if (
      error !== undefined &&
      e["turnComplete"] === true &&
      meta !== undefined &&
      isNative(meta) &&
      "a2a:request" in meta &&
      taskId !== undefined &&
      relayed.some((r) => r.source === source && r.taskId === taskId && r.code === error.code && r.message === error.message && r.usage === usageKey)
    )
      continue;
    if (error !== undefined && taskId !== undefined) relayed.push({ source, taskId, code: error.code, message: error.message, usage: usageKey });
    let slot: number | undefined;
    const repeat =
      error !== undefined && e["partial"] === false && prev !== undefined && !prev.partialFalse && prev.error?.code === error.code && prev.error.message === error.message;
    if (repeat && prev !== undefined) {
      const later = usage ?? prev.usage;
      if (prev.slot !== undefined) {
        if (usage !== undefined) counted[prev.slot] = usage;
        slot = prev.slot;
      } else if (later !== undefined) {
        slot = counted.push(later) - 1;
      }
    } else if (e["partial"] !== true && usage !== undefined) {
      slot = counted.push(usage) - 1;
    }
    previous.set(source, { partialFalse: e["partial"] === false, error, slot, usage });
  }
  let inputTokens = 0;
  let outputTokens = 0;
  for (const u of counted) {
    inputTokens += numberAt(u, "promptTokenCount");
    outputTokens += numberAt(u, "candidatesTokenCount") + numberAt(u, "thoughtsTokenCount");
  }
  return { inputTokens, outputTokens };
}

/** The text as it was streamed: each source's chunks, and a non-partial text that does not close a chunk stream. */
function streamedText(natives: Native[]): string {
  let text = "";
  const streaming = new Set<string>();
  for (const e of natives) {
    const content = e["content"];
    const parts = content !== undefined && isNative(content) ? content["parts"] : undefined;
    const own = Array.isArray(parts)
      ? parts.flatMap((p) => (isNative(p) && typeof p["text"] === "string" && p["thought"] !== true ? [p["text"]] : [])).join("")
      : "";
    const source = sourceOf(e);
    if (e["partial"] === true) {
      text += own;
      if (own.length > 0) streaming.add(source);
    } else if (own.length > 0) {
      if (!streaming.has(source)) text += own;
      streaming.delete(source);
    } else if (e["errorCode"] === undefined && e["finishReason"] === undefined && e["partial"] === false) {
      streaming.delete(source);
    }
  }
  return text;
}

function expectCleanFold(r: Run): void {
  for (const e of r.all) expect(() => AgEvent.parse(e), label(r)).not.toThrow();
  const reducer = new Reducer();
  for (const e of r.all) reducer.push(e);
  expect(reducer.needsResync, label(r)).toBe(false);
  for (const turnId of r.all.flatMap((e) => (e.type === "turn.start" ? [e.turnId] : []))) {
    const own = r.all.filter((e) => e.turnId === turnId);
    const ends = own.filter((e) => TERMINAL.has(e.type));
    expect(ends, `${label(r)} ${turnId}`).toHaveLength(1);
    expect(own.at(-1), `${label(r)} ${turnId}`).toBe(ends[0]);
  }
}

describe("createAdkNormalizer — ADK in-band invocation errors over engine-built runs (§8.0 item 35, §10 item 60)", () => {
  it("every expected leg has runs in both modes, and every run has an expected leg", () => {
    expect(new Set(errorRuns.map((r) => r.leg))).toEqual(new Set(Object.keys(LEGS)));
    expect(errorRuns.length).toBeGreaterThanOrEqual(2 * Object.keys(LEGS).length);
  });

  it("every kept @google/adk 2.5.0 and 2.6.0 run has its version's expectation, and errorRunsAll() holds every one of them but the 2.6.0 credential pause that ends its run", () => {
    expect(kept250Runs.length).toBeGreaterThan(0);
    expect(kept260Runs.length).toBeGreaterThan(0);
    expect(errorRunsAll().filter((r) => r.version === "2.5.0")).toHaveLength(kept250Runs.length);
    const noError = kept260Runs.filter((r) => !meetsInvocationError(r));
    expect(new Set(noError.map((r) => r.leg))).toEqual(new Set(PAUSE_ERROR_THEN_HOST_ERROR));
    for (const r of [...kept250Runs, ...kept260Runs.filter(meetsInvocationError)]) expect(expectOf(r), label(r)).toBeDefined();
    // Each leg whose 2.6.0 expectation differs has its 2.6.0 stream here.
    const differs = Object.keys(LEGS_260).filter((leg) => JSON.stringify(LEGS_260[leg]) !== JSON.stringify(LEGS[leg]));
    expect(differs.filter((leg) => !kept260Runs.some((r) => r.leg === leg))).toEqual([]);
  });

  it("a stream that throws after a credential call: at 2.6.0 the call ran and its ask pauses the first turn; at 2.7.0 ADK yields only the error, so there is no call and no ask, and one turn.error is the invocation's only close", () => {
    const leg = "credential-pause-stream-throw-then-rerun";
    const natives = (r: Run) => JSON.stringify(r.natives);
    const of = (version: Run["version"]) => errorRunsAll().filter((r) => r.leg === leg && r.version === version);
    expect(of("2.6.0")).toHaveLength(2);
    expect(of("2.7.0")).toHaveLength(2);
    for (const r of of("2.6.0")) {
      expect(natives(r), label(r)).toContain("adk_request_credential");
      expect(r.all.some((e) => e.type === "hitl.ask"), label(r)).toBe(true);
    }
    for (const r of of("2.7.0")) {
      expect(r.natives, label(r)).toHaveLength(1);
      expect(natives(r), label(r)).not.toContain("functionCall");
      expect(r.all.some((e) => e.type === "hitl.ask" || e.type === "tool.start"), label(r)).toBe(false);
      expect(r.all.filter((e) => TERMINAL.has(e.type)).map((e) => [e.type, Reflect.get(e, "code")]), label(r)).toEqual([["turn.error", "UNKNOWN_ERROR"]]);
    }
  });

  it("ADK's SSE prompt-feedback runs, in which ADK drops the prompt block, meet no invocation error: no error event and no turn.error, each opened turn has exactly one terminal, and the fold is clean", () => {
    // From @google/adk 2.6.0 the credential pause that ends the run meets none either.
    expect(new Set(noErrorRuns.map((r) => r.file))).toEqual(new Set(["prompt-feedback-only-no-usage.sse.native.json", "prompt-feedback-only-usage.sse.native.json", "credential-pause-usage-report-then-429.sse.native.json"]));
    for (const r of noErrorRuns) {
      expect(r.all.filter((e) => e.type === "error" || e.type === "turn.error"), label(r)).toEqual([]);
      expectCleanFold(r);
    }
  });

  it("every run folds without a resync, every opened turn has exactly one terminal and nothing after it, and no turn closes as success but, without the host-completion event, the one an answer closes before the first in-band error", () => {
    for (const r of [...errorRunsAll(), ...pauseRuns, ...pauseErrorRuns]) {
      expectCleanFold(r);
      const successes = r.all.filter((e) => e.type === "turn.done" && outcomeType(e) === "success");
      if (!r.host && expectOf(r)?.earlyClose === true) {
        expect(successes, label(r)).toHaveLength(1);
        expect(r.all.indexOf(successes[0]!), label(r)).toBeLessThan(r.all.findIndex((e) => e.type === "error"));
      } else expect(successes, label(r)).toEqual([]);
    }
  });

  it("each in-band invocation error yields exactly one error event, carrying its errorCode, from the push() that received it; an aggregate that repeats one yields none, and flush() yields none", () => {
    for (const r of errorRunsAll()) {
      const expected = expectOf(r);
      if (expected === undefined) throw new Error(`no expectation for ${r.leg}`);
      const errors = r.file.includes(".sse.") ? (expected.sseErrors ?? expected.errors) : expected.errors;
      expect(r.all.flatMap((e) => (e.type === "error" ? [e.code] : [])), label(r)).toEqual(errors);
      r.perNative.forEach((batch, i) => {
        for (const e of batch.filter((x) => x.type === "error")) {
          expect(e.type === "error" ? e.code : undefined, `${label(r)} native ${i}`).toBe(inBand(r.natives[i]!)?.code);
        }
      });
      expect(r.flushed.some((e) => e.type === "error"), label(r)).toBe(false);
    }
    for (const r of pauseRuns) expect(r.all.some((e) => e.type === "error"), label(r)).toBe(false);
  });

  it("the text of each message folds once, as it was streamed", () => {
    for (const r of errorRunsAll()) {
      const folded = r.all.flatMap((e) => (e.type === "text.delta" ? [e.delta] : [])).join("");
      expect(folded, label(r)).toBe(streamedText(r.natives));
    }
  });

  it("with no signalled pause and no answer closing a turn before the first in-band error, the invocation's turn closes with exactly one turn.error after every content event, carrying the host-terminal event's code when one was fed, else the first in-band error's, and the field-wise sum of the non-partial usage reports with a repeating aggregate counted once", () => {
    for (const r of errorRunsAll()) {
      const expected = expectOf(r);
      if (expected === undefined || expected.close.paused || (expected.earlyClose === true && !r.host)) continue;
      const ends = r.all.filter((e) => TERMINAL.has(e.type));
      expect(ends.map((e) => e.type), label(r)).toEqual(["turn.error"]);
      const end = ends[0];
      if (end === undefined || end.type !== "turn.error") throw new Error(label(r));
      expect(r.all.at(-1), label(r)).toBe(end);
      expect(end.code, label(r)).toBe(r.hostError?.code ?? expected.close.code);
      const hasFunctionCallRound = r.natives.some((e) => JSON.stringify(e["content"] ?? null).includes('"functionCall"'));
      if (hasFunctionCallRound && r.file.includes(".sse.")) {
        expect(end.usage, label(r)).toBeDefined();
      } else {
        const usage = expectedUsage(r.natives);
        if (usage.inputTokens === 0 && usage.outputTokens === 0) expect(end.usage, label(r)).toBeUndefined();
        else expect(end.usage, label(r)).toMatchObject(usage);
      }
    }
  });

  it("without the host-completion event, when an answer closes a first turn as success before the first in-band error, that turn closes turn.done success with the answer's usage, then the invocation's one turn.error closes a second turn last, carrying the first in-band error's code, and the two terminals' usage sums to the non-partial usage reports, an absent usage counting as zero", () => {
    const early = errorRunsAll().filter((r) => !r.host && expectOf(r)?.earlyClose === true);
    expect(new Set(early.map((r) => r.leg))).toEqual(new Set(Object.keys(LEGS).filter((leg) => LEGS[leg]?.earlyClose === true)));
    for (const r of early) {
      const expected = expectOf(r);
      if (expected === undefined) throw new Error(label(r));
      const ends = r.all.filter((e) => TERMINAL.has(e.type));
      expect(ends.map((e) => e.type), label(r)).toEqual(["turn.done", "turn.error"]);
      const [done, error] = ends;
      if (done?.type !== "turn.done" || error?.type !== "turn.error") throw new Error(label(r));
      expect(outcomeType(done), label(r)).toBe("success");
      expect(done.turnId, label(r)).not.toBe(error.turnId);
      expect(r.all.at(-1), label(r)).toBe(error);
      expect(r.all.indexOf(done), label(r)).toBeLessThan(r.all.findIndex((e) => e.type === "error"));
      expect(error.code, label(r)).toBe(expected.close.code);
      const count = (u: unknown, k: string): number => {
        const v: unknown = typeof u === "object" && u !== null ? Reflect.get(u, k) : undefined;
        return typeof v === "number" ? v : 0;
      };
      const usage = expectedUsage(r.natives);
      expect(count(done.usage, "inputTokens") + count(error.usage, "inputTokens"), label(r)).toBe(usage.inputTokens);
      expect(count(done.usage, "outputTokens") + count(error.usage, "outputTokens"), label(r)).toBe(usage.outputTokens);
      expect(count(done.usage, "inputTokens"), label(r)).toBeGreaterThan(0);
    }
  });

  it("the two arrival orders of each ParallelAgent and parallel-Workflow run give the same terminal type and usage, and with one erroring branch the same code", () => {
    const pairs = errorRuns.filter((r) => r.leg.endsWith("-a-first"));
    expect(pairs.length).toBeGreaterThan(0);
    for (const a of pairs) {
      const b = errorRuns.find((r) => r.file === a.file.replace("-a-first", "-b-first") && r.host === a.host);
      if (b === undefined) continue; // a leg that exists in one order only in this mode
      const endOf = (r: Run) => r.all.filter((e) => TERMINAL.has(e.type)).at(-1);
      const ea = endOf(a);
      const eb = endOf(b);
      expect(eb?.type, label(b)).toBe(ea?.type);
      expect(eb !== undefined && "usage" in eb ? eb.usage : undefined, label(b)).toEqual(ea !== undefined && "usage" in ea ? ea.usage : undefined);
      if (a.leg.includes("one-")) expect(eb !== undefined && eb.type === "turn.error" ? eb.code : undefined, label(b)).toBe(ea !== undefined && ea.type === "turn.error" ? ea.code : undefined);
    }
  });

  it("with a signalled pause, the asking turn closes turn.done paused with its asks, then exactly one other top-level turn, opened after that close and carrying one message with no content, closes turn.error; bare, flush() opens no turn or message but that one", () => {
    const paused = [...errorRunsAll().filter((r) => expectOf(r)?.close.paused === true), ...pauseRuns, ...pauseErrorRuns];
    expect(paused.length).toBeGreaterThan(0);
    for (const r of paused) {
      const ends = r.all.filter((e) => TERMINAL.has(e.type));
      expect(ends.map((e) => e.type), label(r)).toEqual(["turn.done", "turn.error"]);
      const [done, error] = ends;
      if (done === undefined || done.type !== "turn.done" || error === undefined || error.type !== "turn.error") throw new Error(label(r));
      expect(outcomeType(done), label(r)).toBe("paused");
      expect(done.finishReason, label(r)).toBe("paused");
      const asks = outcomeAsks(done);
      expect(Array.isArray(asks) ? asks.length : 0, label(r)).toBeGreaterThan(0);
      expect(error.code, label(r)).toBe(r.hostError?.code ?? expectOf(r)?.close.code);
      expect(error.usage, label(r)).toEqual(r.hostError?.usage);
      const errorMessage = r.all.find((e) => e.type === "message.start" && e.turnId === error.turnId);
      const errorTurn = r.all.filter((e) => e.turnId === error.turnId || (e.type === "message.end" && e.id === errorMessage?.id));
      expect(errorTurn.map((e) => e.type), label(r)).toEqual(["turn.start", "message.start", "message.end", "turn.error"]);
      expect(r.all.indexOf(errorTurn[0]!), label(r)).toBeGreaterThan(r.all.indexOf(done));
      if (!r.host) {
        const opened = r.flushed.filter((e) => e.type === "turn.start" || e.type === "message.start").map((e) => e.turnId);
        // A host-terminal event opens the error turn from its own push().
        expect(opened, label(r)).toEqual(r.hostError === undefined ? [error.turnId, error.turnId] : []);
      }
    }
  });

  it("after a signalled pause and an in-band error, a host-terminal event closes the asking turn paused, then the one error turn with the host's code and only the host's usage, on the engine-built runs, bare and with host completion", () => {
    // The engine-built run of this shape is the kept @google/adk 2.5.0 stream: from 2.6.0 the agent stops at its pause.
    expect(pauseErrorRuns.length).toBeGreaterThanOrEqual(2);
    expect(pauseStopRuns.length).toBeGreaterThanOrEqual(2);
    for (const r of pauseStopRuns) expect(r.natives.some((e) => inBand(e) !== undefined), `${label(r)}: the agent stops at its pause`).toBe(false);
    for (const r of pauseErrorRuns) {
      expectCleanFold(r);
      expect(r.all.flatMap((e) => (e.type === "error" ? [e.code] : [])), label(r)).toEqual(expectOf(r)?.errors);
      const ends = r.all.filter((e) => TERMINAL.has(e.type));
      expect(ends.map((e) => e.type), label(r)).toEqual(["turn.done", "turn.error"]);
      const [done, error] = ends;
      expect(done === undefined ? undefined : outcomeType(done), label(r)).toBe("paused");
      expect(error === undefined ? undefined : Reflect.get(error, "code"), label(r)).toBe(THROWN_AFTER_PAUSE_WITH_USAGE.code);
      expect(error === undefined ? undefined : Reflect.get(error, "usage"), label(r)).toEqual(THROWN_AFTER_PAUSE_WITH_USAGE.usage);
    }
  });

  it("a Workflow whose entry runs one agent twice concurrently without a sub-branch, both runs ending on a block: each run's block counts once (twice the block's usage), and the one turn.error carries the first in-band code without the host-terminal event and the thrown error's code with it", () => {
    const leg = "workflow-runnode-same-agent-twice-blocked";
    const files = readdirSync(join(FIXTURES, "adk-error")).filter((f) => f.startsWith(`${leg}.`) && f.endsWith(".native.json"));
    expect(files.length).toBeGreaterThanOrEqual(2);
    for (const f of files) {
      const path = join(FIXTURES, "adk-error", f);
      const natives = readNatives(path);
      const thrown = thrownOf(path);
      expect(thrown, f).toBeDefined();
      for (const host of [false, true]) {
        for (const [fed, code] of [
          [undefined, "SAFETY"],
          [thrown, thrown?.code],
        ] as const) {
          const r = fold(f, leg, natives, host, fed);
          const label = `${f} host=${host} fed=${fed !== undefined}`;
          expectCleanFold(r);
          const ends = r.all.filter((e) => TERMINAL.has(e.type));
          expect(ends.map((e) => [e.type, Reflect.get(e, "code")]), label).toEqual([["turn.error", code]]);
          expect(Reflect.get(ends[0] ?? {}, "usage"), label).toMatchObject(expectedUsage(natives));
          expect(expectedUsage(natives), label).toEqual({ inputTokens: 20, outputTokens: 10 });
        }
      }
    }
  });
});

describe("createAdkNormalizer — a host-terminal error after an in-band error", () => {
  /** The expected field-wise sum: per-kind counts add (absent is 0); a total
   *  or a cost adds only when both records carry it, and is omitted otherwise. */
  const expectedSum = (accumulated: unknown, host: { [k: string]: number }): { [k: string]: unknown } => {
    const acc: { [k: string]: unknown } = typeof accumulated === "object" && accumulated !== null ? { ...accumulated } : {};
    const out: { [k: string]: unknown } = { ...acc };
    const aggregates = new Set(["totalTokens", "totalTokensRaw", "costUsd"]);
    for (const k of new Set([...Object.keys(acc), ...Object.keys(host)])) {
      const x = acc[k];
      const y = host[k];
      if (aggregates.has(k)) {
        if (typeof x === "number" && typeof y === "number") out[k] = x + y;
        else delete out[k];
      } else if (typeof y === "number") out[k] = (typeof x === "number" ? x : 0) + y;
    }
    return out;
  };

  it("an invocation that met an in-band error and ends with the host's error carrying usage closes one turn.error with the host's code and the turn's accumulated usage plus the host's, field by field, a total only when both carry one", () => {
    for (const i of [0, 1]) {
      for (const host of [false, true]) {
        for (const [shape, hostUsage] of [
          ["with a total", { inputTokens: 900 + i, outputTokens: 90, totalTokens: 990 + i }],
          ["counts, no total", { inputTokens: 900 + i, outputTokens: 90 }],
        ] as const) {
          const label = `#${i} host=${host} ${shape}`;
          const inv = `inv-host-usage-${i}`;
          const natives: Native[] = [
            { invocationId: inv, author: "worker", content: { role: "model", parts: [{ functionCall: { name: "lookup", args: {}, id: `fc-${i}` } }] }, usageMetadata: { promptTokenCount: 10 + i, candidatesTokenCount: 5, totalTokenCount: 15 + i } },
            { invocationId: inv, author: "worker", errorCode: "RESOURCE_EXHAUSTED", errorMessage: `quota ${i}`, usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 0, totalTokenCount: 7 } },
          ];
          const closeOf = (hostError: HostError) => fold("synthetic", "host-usage", natives, host, hostError).all.filter((e) => e.type === "turn.error");
          const withUsage = closeOf({ code: "UNAVAILABLE", message: `run failed ${i}`, usage: hostUsage });
          const without = closeOf({ code: "UNAVAILABLE", message: `run failed ${i}` });
          expect(withUsage, label).toHaveLength(1);
          expect(withUsage[0], label).toMatchObject({ code: "UNAVAILABLE" });
          const usageOf = (e: AgEvent | undefined): unknown => (e === undefined ? undefined : Reflect.get(e, "usage"));
          const accumulated = usageOf(without[0]);
          expect(accumulated, label).toBeDefined();
          expect(usageOf(withUsage[0]), label).toEqual(expectedSum(accumulated, hostUsage));
          expect(usageOf(withUsage[0]), label).not.toEqual(accumulated);
        }
      }
    }
  });
});

describe("createAdkNormalizer — an event with an error message and no error code after a relayed block", () => {
  // The shape a LoopAgent over a RemoteA2AAgent yields at @google/adk 2.1.0:
  // the first remote run ends on a relayed block, and the second iteration's
  // empty A2A message fails in the remote executor, which the relay reports as
  // an event with an errorMessage, no errorCode, no usage and no relay entries.
  it("is not an invocation error and not a repeat of the relayed block: the relayed block yields the only error event, and the turn closes with one turn.error carrying the block's code and usage", () => {
    for (const [i, usage] of [[0, { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }], [1, undefined]] as const) {
      for (const host of [false, true]) {
        const label = `#${i} host=${host}`;
        const inv = `inv-no-code-${i}`;
        const block: Native = {
          invocationId: inv,
          author: "helper",
          turnComplete: true,
          errorCode: "SAFETY",
          errorMessage: "The response was blocked for safety.",
          ...(usage !== undefined ? { usageMetadata: usage } : {}),
          customMetadata: { "a2a:request": {}, "a2a:response": { kind: "status-update" }, "a2a:task_id": `task-${i}`, "a2a:context_id": `ctx-${i}` },
        };
        const noCode: Native = { invocationId: inv, author: "helper", turnComplete: true, errorMessage: "partOrString cannot be an empty array" };
        const run = fold("synthetic", "no-code-after-relayed-block", [block, noCode], host, undefined);
        expect(run.perNative[0]?.filter((e) => e.type === "error").map((e) => Reflect.get(e, "code")), label).toEqual(["SAFETY"]);
        expect(run.perNative[1]?.some((e) => e.type === "error"), label).toBe(false);
        const closes = run.all.filter((e) => TERMINAL.has(e.type));
        expect(closes.map((e) => [e.type, Reflect.get(e, "code")]), label).toEqual([["turn.error", "SAFETY"]]);
        const alone = fold("synthetic", "relayed-block-alone", [block], host, undefined).all.find((e) => e.type === "turn.error");
        expect(Reflect.get(closes[0] ?? {}, "usage"), label).toEqual(alone === undefined ? undefined : Reflect.get(alone, "usage"));
        expectCleanFold(run);
      }
    }
  });
});
