/**
 * The google-adk oracle leg-modes whose engine streams differ between @google/adk 2.5.0 and 2.6.0.
 *
 * A leg-mode's 2.6.0 stream is the one fixtures/adk-oracle-2.6.0 keeps, if it changed again at 2.7.0, else the live one
 * in fixtures/adk-oracle (adk-engine-2.6.0.test.ts covers what changed at 2.7.0). With ADK's random ids, timestamps and the legs' random state value masked, the leg-modes listed in
 * fixtures/adk-oracle-2.5.0/HASHES.txt differ from their 2.5.0 streams; every other leg-mode is the same at both.
 * fixtures/adk-oracle-2.5.0 keeps those leg-modes as the generator wrote them at 2.5.0, byte for byte, with their fold
 * records (expected.json). The generator neither writes nor deletes that directory, and the oracle gate does not read
 * it: this file does.
 *
 * What it holds, while the peer range admits 2.5.0:
 * - every one of those folds has the same record at 2.5.0 as at 2.6.0;
 * - from 2.6.0, in SSE, a step whose final response carries no content (here, an after-model callback that removed the text
 *   and kept the usage) does not end the agent's turn, and ADK calls the model again: a before-model callback that
 *   answers a later call answers twice, and a callback that strips every final runs the model up to the run's
 *   model-call cap, whose error ends the stream;
 * - from 2.6.0 an output schema answered through set_model_response shows the call, its response with
 *   actions.setModelResponse, and a final model text holding the JSON; at 2.5.0 the stream held only JSON text.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AgEvent } from "@silverprotocol/core";
import { emit, scoreLeg, type FoldRecord, type Oracle } from "./adk-oracle/oracle.js";

const NOW = new URL("../fixtures/adk-oracle/", import.meta.url);
const OLD = new URL("../fixtures/adk-oracle-2.5.0/", import.meta.url);
const MID = new URL("../fixtures/adk-oracle-2.6.0/", import.meta.url);
const inMid = new Set(readdirSync(MID));

type Native = Record<string, unknown> & { content?: { role?: string; parts?: Array<Record<string, unknown>> }; actions?: Record<string, unknown> };
const read = <T>(dir: URL, name: string) => JSON.parse(readFileSync(new URL(name, dir), "utf8")) as T;
const sha16 = (name: string) => createHash("sha256").update(readFileSync(new URL(name, OLD))).digest("hex").slice(0, 16);

/** The leg-modes HASHES.txt pins, from its native file names (`<leg>.<mode>.2.5.0.native.json`). */
const pinned: Record<string, string> = {};
for (const line of readFileSync(new URL("HASHES.txt", OLD), "utf8").split("\n")) {
  if (line === "" || line.startsWith("#")) continue;
  const m = /^([0-9a-f]{16}) (\S+)$/.exec(line);
  if (m === null) throw new Error(`HASHES.txt: ${line}`);
  pinned[m[2]!] = m[1]!;
}
const LEG_MODES = Object.keys(pinned)
  .filter((n) => n.endsWith(".2.5.0.native.json"))
  .map((n) => n.slice(0, -".2.5.0.native.json".length))
  .sort();

const at = (version: "2.5.0" | "2.6.0", legMode: string) =>
  version === "2.5.0"
    ? { o: read<Oracle>(OLD, `${legMode}.2.5.0.oracle.json`), natives: read<Native[]>(OLD, `${legMode}.2.5.0.native.json`) }
    : inMid.has(`${legMode}.2.6.0.native.json`)
      ? { o: read<Oracle>(MID, `${legMode}.2.6.0.oracle.json`), natives: read<Native[]>(MID, `${legMode}.2.6.0.native.json`) }
      : { o: read<Oracle>(NOW, `${legMode}.oracle.json`), natives: read<Native[]>(NOW, `${legMode}.native.json`) };

/** ADK's random values, masked: each event's id, invocationId and timestamp, UUID-shaped strings at any depth, and
 *  the legs' random state value (adk-oracle/legs.ts, setState). */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
function masked(v: unknown, key?: string): unknown {
  if (Array.isArray(v)) return v.map((x) => masked(x));
  if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, masked(x, k)]));
  if (key === "k" && typeof v === "number") return "<random>";
  if (key === "id" || key === "invocationId" || key === "timestamp") return "<random>";
  return typeof v === "string" ? v.replace(UUID, "<uuid>") : v;
}

describe("adk oracle 2.5.0 fixtures: bytes", () => {
  it("the directory is the pinned leg-modes' natives and sidecars, HASHES.txt and expected.json, and each is still a leg-mode of fixtures/adk-oracle", () => {
    expect(LEG_MODES.length).toBeGreaterThan(0);
    const want = LEG_MODES.flatMap((l) => [`${l}.2.5.0.native.json`, `${l}.2.5.0.oracle.json`]);
    expect(Object.keys(pinned).sort()).toEqual(want.sort());
    expect(readdirSync(OLD).sort()).toEqual([...want, "HASHES.txt", "expected.json", "provenance.json"].sort());
    const now = new Set(readdirSync(NOW));
    for (const l of LEG_MODES) expect(now.has(`${l}.oracle.json`) && now.has(`${l}.native.json`), l).toBe(true);
  });

  it("each file's bytes match HASHES.txt", () => {
    for (const [name, h] of Object.entries(pinned)) expect(sha16(name), name).toBe(h);
  });
});

describe("adk oracle fixtures: what differs between 2.5.0 and 2.6.0", () => {
  it("the 2.6.0 streams read from the kept set are the leg-modes that changed at both versions", () => {
    expect(LEG_MODES.filter((l) => inMid.has(`${l}.2.6.0.native.json`))).toEqual([
      "fc-mid-stream-then-429-loop.np",
      "relay-status-and-artifact-then-task-snapshot.np",
      "relay-status-stream-then-task-snapshot-extends.np",
      "relay-status-stream-then-task-snapshot.np",
      "relay-throw-then-oneshot-pass.np",
      "set-model-response.np",
      "strip-flush-before-fc-fresh-usage-usage.np",
      "strip-split-flush-before-fc-fresh-usage.np",
    ]);
  });

  it("with ADK's random values masked, each pinned 2.5.0 stream differs from its 2.6.0 stream", () => {
    for (const l of LEG_MODES) expect(JSON.stringify(masked(at("2.5.0", l).natives)) === JSON.stringify(masked(at("2.6.0", l).natives)), l).toBe(false);
  });

  it("each 2.5.0 fold's record equals fixtures/adk-oracle-2.5.0/expected.json, and equals the same fold's record at 2.6.0", () => {
    const want = read<Record<string, FoldRecord>>(OLD, "expected.json");
    const nowWant = { ...read<Record<string, FoldRecord>>(NOW, "expected.json"), ...read<Record<string, FoldRecord>>(MID, "expected.json") };
    const got: Record<string, FoldRecord> = {};
    for (const l of LEG_MODES) {
      const { o, natives } = at("2.5.0", l);
      const { bare, hc } = scoreLeg(o, natives);
      got[`${l}.bare`] = bare;
      got[`${l}.hc`] = hc;
    }
    expect(got).toEqual(want);
    // 2.5.0 writes the structured answer as text and 2.6.0 runs a tool for it, so only the reading that is not expected
    // scores differently there.
    const expectedReading = (k: string, r: FoldRecord | undefined) => (k.startsWith("set-model-response.") && r !== undefined ? { ...r, alt: undefined } : r);
    for (const k of Object.keys(got)) expect(expectedReading(k, got[k]), k).toEqual(expectedReading(k, nowWant[k]));
  });

  /** Non-partial model events whose only part is the text `t`. */
  const answers = (natives: Native[], t: string) =>
    natives.filter((e) => e.partial !== true && JSON.stringify(e.content?.parts) === JSON.stringify([{ text: t }])).length;

  it("a before-model callback after a stripped final answers once at 2.5.0 and twice at 2.6.0: the stripped step calls the model again", () => {
    const legs = ["strip-first-final-usage-then-before-model-prefix", "loop-strip-first-fresh-usage-before-model-prefix", "loop-strip-first-fresh-usage-state-before-model-prefix"];
    for (const leg of legs)
      for (const mode of ["np", "prog"]) {
        const l = `${leg}.${mode}`;
        expect(LEG_MODES, l).toContain(l);
        expect([answers(at("2.5.0", l).natives, "Hel"), answers(at("2.6.0", l).natives, "Hel")], l).toEqual([1, 2]);
        const units = (v: "2.5.0" | "2.6.0") => JSON.stringify(at(v, l).o.readings.raw).match(/"call":"before-model(#\d+)?"/g)?.length ?? 0;
        expect([units("2.5.0"), units("2.6.0")], l).toEqual([1, 2]);
      }
  });

  it("a callback that strips every final: at 2.6.0 the model runs until the run's model-call cap, whose error ends the stream; at 2.5.0 the loop's two passes end without one", () => {
    for (const mode of ["np", "prog"]) {
      const l = `strip-every-final-usage-loop.${mode}`;
      const old = at("2.5.0", l).natives;
      const now = at("2.6.0", l).natives;
      expect(old.some((e) => e.errorCode !== undefined), l).toBe(false);
      expect(now.at(-1)?.errorCode, l).toBe("UNKNOWN_ERROR");
      expect(now.at(-1)?.errorMessage, l).toBe("Max number of llm calls limit of 8 exceeded");
    }
  });

  /** A fold's tool and turn-close events, without ids, seqs or timestamps. */
  const lifecycle = (v: "2.5.0" | "2.6.0", legMode: string) => {
    const { o, natives } = at(v, legMode);
    return emit(natives, true, o.threw).flatMap((e: AgEvent) => {
      const x = e as AgEvent & Record<string, unknown>;
      if (e.type === "tool.start") return [`tool.start ${String(x["name"])}`];
      if (e.type === "tool.done") return [`tool.done ${String(x["outcome"])}`];
      if (e.type === "turn.done") return [`turn.done ${(x["outcome"] as { type: string }).type}`];
      return [];
    });
  };

  it("set_model_response: at 2.5.0 the stream holds the answer as JSON text only; at 2.6.0 it holds the call, its response carrying actions.setModelResponse, and the answer as a final model text", () => {
    for (const mode of ["np", "prog"]) {
      const l = `set-model-response.${mode}`;
      const old = at("2.5.0", l).natives;
      const now = at("2.6.0", l).natives;
      const calls = (n: Native[]) => n.flatMap((e) => (e.content?.parts ?? []).filter((p) => p["functionCall"] !== undefined));
      expect(calls(old), l).toEqual([]);
      expect(old.at(-1)?.content?.parts, l).toEqual([{ text: '{"answer":"x"}' }]);
      expect(old.at(-1)?.actions?.["skipSummarization"], l).toBe(true);
      expect(calls(now).length, l).toBeGreaterThan(0);
      const response = now.find((e) => (e.content?.parts ?? []).some((p) => p["functionResponse"] !== undefined));
      expect(response?.actions?.["setModelResponse"], l).toEqual({ answer: "x" });
      expect(now.at(-1)?.content, l).toEqual({ role: "model", parts: [{ text: '{"answer":"x"}' }] });
      expect(now.at(-1)?.actions?.["setModelResponse"], l).toEqual({ answer: "x" });
      expect(lifecycle("2.5.0", l), l).toEqual(["turn.done success"]);
      expect(lifecycle("2.6.0", l), l).toEqual(["tool.start set_model_response", "tool.done ok", "turn.done success"]);
    }
  });
});
