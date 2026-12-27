/**
 * The google-adk engine fixtures whose streams differ between @google/adk 2.6.0 and 2.7.0.
 *
 * fixtures/adk-error, adk-pause, adk-p124 and adk-oracle hold each run as its generator writes it at the version
 * packages/e2e pins (2.7.0). With ADK's random values masked, the runs listed in each fixtures/<set>-2.6.0/HASHES.txt
 * differ from their 2.6.0 streams; every other run is the same at both. fixtures/<set>-2.6.0 keeps those runs as the
 * generator wrote them at 2.6.0, byte for byte (adk-oracle's with their sidecars and fold records). The generators
 * neither write nor delete those directories.
 *
 * Five engine changes account for every difference:
 * - in SSE, a step's finish reason and usage ride its function call; to 2.6.0 a content-less report followed the
 *   tool's response;
 * - a Gemini rate limit (HTTP 429, thrown as @google/genai's ApiError, which the generator now throws too) has the code UNKNOWN_ERROR, with a guidance text before the API's own; to 2.6.0 the
 *   code was "429";
 * - in SSE, with progressive streaming off, a model stream that throws after a function call no longer yields the call
 *   or runs the tool;
 * - a remote agent's progress (a submitted or working status) is marked as a thought;
 * - a Live usage report names its output tokens candidatesTokenCount; to 2.6.0, responseTokenCount.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import type { AgEvent, JsonValue } from "@silverprotocol/core";
import { scoreLeg, type FoldRecord, type Oracle } from "./adk-oracle/oracle.js";

const FIXTURES = new URL("../fixtures/", import.meta.url);
const SETS = ["adk-error", "adk-pause", "adk-p124", "adk-oracle"] as const;
type Part = Record<string, unknown> & { text?: string };
type Native = Record<string, unknown> & { errorCode?: string; errorMessage?: string; finishReason?: string; content?: { parts?: Part[] }; usageMetadata?: Record<string, unknown> };

const dirOf = (set: string, kept: boolean) => new URL(`${set}${kept ? "-2.6.0" : ""}/`, FIXTURES);
const read = <T = Native[]>(dir: URL, name: string): T => JSON.parse(readFileSync(new URL(name, dir), "utf8")) as T;
const liveName = (kept: string) => kept.replace(".2.6.0.", ".");
const pins: Record<string, Record<string, string>> = Object.fromEntries(
  SETS.map((set) => [
    set,
    Object.fromEntries(
      readFileSync(new URL("HASHES.txt", dirOf(set, true)), "utf8")
        .split("\n")
        .filter((l) => l !== "" && !l.startsWith("#"))
        .map((l) => {
          const m = /^([0-9a-f]{16}) (\S+)$/.exec(l);
          if (m === null) throw new Error(`${set}-2.6.0/HASHES.txt: ${l}`);
          return [m[2]!, m[1]!];
        }),
    ),
  ]),
);
/** Every kept stream, with its 2.7.0 twin. */
const RUNS = SETS.flatMap((set) =>
  Object.keys(pins[set]!)
    .filter((n) => n.endsWith(".native.json"))
    .map((n) => ({ set, run: `${set}/${n.replace(".2.6.0.native.json", "")}`, old: read(dirOf(set, true), n), now: read(dirOf(set, false), liveName(n)) })),
);

/** ADK's random values, masked, and the oracle legs' random state value (adk-oracle/legs.ts, setState). */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
function masked(v: unknown, key?: string): unknown {
  if (Array.isArray(v)) return v.map((x) => masked(x));
  if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k.replace(UUID, "<uuid>"), masked(x, k)]).sort(([a], [b]) => (String(a) < String(b) ? -1 : 1)));
  if (key === "id" || key === "invocationId" || key === "timestamp" || (key === "k" && typeof v === "number")) return "<random>";
  return typeof v === "string" ? v.replace(UUID, "<uuid>") : v;
}
const parts = (e: Native) => e.content?.parts ?? [];
const hasCall = (e: Native) => parts(e).some((p) => p["functionCall"] !== undefined);
const isRateLimit = (e: Native) => e.errorCode === "429" || (e.errorCode === "UNKNOWN_ERROR" && (e.errorMessage ?? "").includes('"code":429'));
/** The content-less report that closed an SSE step with a function call. */
const isStepReport = (e: Native, i: number, all: Native[]) => parts(e).length === 0 && e.errorCode === undefined && e.usageMetadata !== undefined && all.slice(0, i).some(hasCall);

/** The runs whose model stream throws after a function call. */
const THROWN_AFTER_CALL = ["adk-error/credential-pause-stream-throw-then-rerun.sse", "adk-oracle/fc-mid-stream-then-429-loop.np"];

/** A stream without the other four changes. */
function without(natives: Native[]): unknown {
  return masked(
    natives
      .filter((e, i, all) => !isStepReport(e, i, all))
      .map((e) => {
        const { usageMetadata, finishReason, ...rest } = e;
        const out: Native = { ...rest };
        if (!hasCall(e)) {
          if (finishReason !== undefined) out.finishReason = finishReason;
          if (usageMetadata !== undefined) out.usageMetadata = Object.fromEntries(Object.entries(usageMetadata).map(([k, v]) => [k === "responseTokenCount" ? "candidatesTokenCount" : k, v]));
        }
        if (isRateLimit(e)) Object.assign(out, { errorCode: "<429>", errorMessage: "<429>" });
        if (e.content?.parts !== undefined) out.content = { ...e.content, parts: e.content.parts.map(({ thought: _thought, ...p }) => p) };
        return out;
      }),
  );
}

describe("adk engine 2.6.0 fixtures: bytes", () => {
  it.each(SETS)("%s-2.6.0 is its pinned files, each file is still a run of the live set, and each file's bytes match", (set) => {
    const names = Object.keys(pins[set]!);
    expect(names.length).toBeGreaterThan(0);
    expect(readdirSync(dirOf(set, true)).sort()).toEqual([...names, "HASHES.txt", "provenance.json", ...(set === "adk-oracle" ? ["expected.json"] : [])].sort());
    const live = new Set(readdirSync(dirOf(set, false)));
    for (const n of names) {
      expect(live.has(liveName(n)), n).toBe(true);
      expect(createHash("sha256").update(readFileSync(new URL(n, dirOf(set, true)))).digest("hex").slice(0, 16), n).toBe(pins[set]![n]);
    }
  });
});

describe("adk engine fixtures: what differs between 2.6.0 and 2.7.0", () => {
  it("each kept stream differs from its 2.7.0 twin, and with the five changes taken out the two are equal", () => {
    expect(Object.fromEntries(SETS.map((s) => [s, RUNS.filter((r) => r.set === s).length]))).toEqual({ "adk-error": 19, "adk-pause": 1, "adk-p124": 2, "adk-oracle": 42 });
    for (const { run, old, now } of RUNS) {
      expect(JSON.stringify(masked(old)) === JSON.stringify(masked(now)), run).toBe(false);
      if (!THROWN_AFTER_CALL.includes(run)) expect(without(now), run).toEqual(without(old));
    }
  });

  it("SSE: a step's finish reason and usage ride its function call, and no content-less report follows", () => {
    const moved = RUNS.filter(({ run, old }) => old.some(isStepReport) && !THROWN_AFTER_CALL.includes(run));
    expect(moved.length).toBeGreaterThan(5);
    for (const { run, old, now } of moved) {
      expect(now.some(isStepReport), run).toBe(false);
      const report = old.find(isStepReport)!;
      const call = now.find(hasCall)!;
      expect(call.usageMetadata, run).toEqual(report.usageMetadata);
      expect(call.finishReason, run).toBe(report.finishReason);
    }
    const finished = (n: Native[]) => n.filter((e) => hasCall(e) && e.finishReason === "STOP").length;
    // Runs whose earlier report had been stripped, or that had none: only the call's finish reason is new.
    const marked = RUNS.filter(({ old, now }) => !old.some(isStepReport) && finished(now) > finished(old));
    expect(marked.map(({ run }) => run)).toEqual([
      "adk-oracle/set-model-response.np",
      "adk-oracle/strip-split-flush-before-fc-fresh-empty.np",
      "adk-oracle/strip-split-flush-before-fc-fresh-usage.np",
      "adk-oracle/strip-split-flush-before-fc-spread.np",
    ]);
  });

  it("a rate limit's code is UNKNOWN_ERROR, with the API's own error inside the message", () => {
    const limited = RUNS.filter(({ set, old }) => set === "adk-error" && old.some((e) => e.errorCode === "429"));
    expect(limited.length).toBeGreaterThan(10);
    for (const { run, now } of limited) {
      expect(now.some((e) => e.errorCode === "429"), run).toBe(false);
      expect(now.some((e) => e.errorCode === "UNKNOWN_ERROR" && isRateLimit(e)), run).toBe(true);
    }
  });

  it("SSE: a model stream that throws after a function call yields neither the call nor the tool's response", () => {
    for (const name of THROWN_AFTER_CALL) {
      const { old, now } = RUNS.find(({ run }) => run === name)!;
      const answered = (n: Native[]) => n.some((e) => parts(e).some((p) => p["functionResponse"] !== undefined));
      expect([old.some(hasCall), answered(old)], name).toEqual([true, true]);
      expect([now.some(hasCall), answered(now)], name).toEqual([false, false]);
      expect(now.some(isRateLimit), name).toBe(true);
    }
  });

  it("a remote agent's progress is a thought, and folds as reasoning; at 2.6.0 it folds as text", () => {
    const thoughts = (n: Native[]) => n.flatMap((e) => parts(e).filter((p) => p["thought"] === true && typeof p.text === "string").map((p) => p.text!));
    const progress = RUNS.filter(({ run }) => run.startsWith("adk-oracle/relay-"));
    expect(progress.length).toBeGreaterThan(20);
    const deltas = (n: Native[], type: AgEvent["type"]) => {
      const facet = createAdkNormalizer({ invokeId: "o", hostCompletion: true });
      return [...n.flatMap((e) => facet.push(e as JsonValue)), ...facet.flush()].flatMap((e) => (e.type === type && "delta" in e ? [e.delta as string] : [])).join("");
    };
    for (const { run, old, now } of progress) {
      expect(thoughts(old), run).toEqual([]);
      expect(thoughts(now).length, run).toBeGreaterThan(0);
      expect(deltas(old, "reasoning.delta"), run).toBe("");
      expect(deltas(now, "reasoning.delta"), run).toBe(run.includes("relay-echo-") ? "" : thoughts(now).join(""));
    }
  });

  it("Live: a usage report's output tokens are candidatesTokenCount, and both names give the same usage", () => {
    const live = RUNS.filter(({ run }) => run.endsWith(".live"));
    expect(live.length).toBeGreaterThan(5);
    const usages = (n: Native[]) => {
      const facet = createAdkNormalizer({ invokeId: "o", hostCompletion: true });
      return [...n.flatMap((e) => facet.push(e as JsonValue)), ...facet.flush()].flatMap((e) => ("usage" in e && e.usage !== undefined ? [e.usage] : []));
    };
    for (const { run, old, now } of live) {
      expect(old.some((e) => e.usageMetadata?.["responseTokenCount"] !== undefined), run).toBe(true);
      expect(now.some((e) => e.usageMetadata?.["responseTokenCount"] !== undefined), run).toBe(false);
      expect(usages(now), run).toEqual(usages(old));
      expect(usages(now).length, run).toBeGreaterThan(0);
    }
  });

  it("each kept oracle stream still folds to its 2.6.0 record", () => {
    const want = read<Record<string, FoldRecord>>(dirOf("adk-oracle", true), "expected.json");
    const got: Record<string, FoldRecord> = {};
    for (const n of Object.keys(pins["adk-oracle"]!).filter((x) => x.endsWith(".oracle.json"))) {
      const { bare, hc } = scoreLeg(read<Oracle>(dirOf("adk-oracle", true), n), read(dirOf("adk-oracle", true), n.replace(".oracle.json", ".native.json")));
      const leg = n.replace(".2.6.0.oracle.json", "");
      got[`${leg}.bare`] = bare;
      got[`${leg}.hc`] = hc;
    }
    expect(got).toEqual(want);
  });
});
