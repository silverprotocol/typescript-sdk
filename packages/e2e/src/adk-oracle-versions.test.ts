/**
 * The google-adk oracle leg-modes whose engine streams differ between @google/adk 2.4.0 and 2.5.0.
 *
 * Nine progressive-SSE leg-modes differ between their 2.4.0 and 2.5.0 streams, with ADK's random ids, timestamps and
 * the legs' random state value masked; every other leg-mode is the same at both. fixtures/adk-oracle-2.4.0 keeps
 * those nine as the generator wrote them at 2.4.0, byte for byte (HASHES.txt), with their fold records
 * (expected.json). Their 2.5.0 streams are in fixtures/adk-oracle-2.5.0 for a leg-mode whose stream also changed at
 * 2.6.0 (adk-oracle-2.5.0.test.ts), else in fixtures/adk-oracle, which the generator writes at the pinned version.
 * The generator neither writes nor deletes either kept directory, and the oracle gate does not read them: this file
 * reads the 2.4.0 one.
 *
 * What it holds, for events that an app stored under 2.4.0 (the peer range begins at 2.7.0):
 * - seven of the nine run a tool twice at 2.4.0 and yield two results under one call id. The first is the call's
 *   result, the second one provider-raw block, and all seven fold clean, as they do at 2.5.0, where a tool runs once;
 * - two (fc-mid-stream-*) score MATCH at both, so the text oracle cannot see them, but their tool lifecycle differs:
 *   at 2.4.0 the partial call c1 runs and closes with tool.done ok; at 2.5.0 ADK does not run it, and the fold leaves
 *   tool.start c1 with no tool.done.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AgEvent } from "@silverprotocol/core";
import { emit, scoreLeg, type FoldRecord, type Oracle } from "./adk-oracle/oracle.js";

const NOW = new URL("../fixtures/adk-oracle/", import.meta.url);
const KEPT_250 = new URL("../fixtures/adk-oracle-2.5.0/", import.meta.url);
const kept250 = new Set(readdirSync(KEPT_250));
const OLD = new URL("../fixtures/adk-oracle-2.4.0/", import.meta.url);

const TWICE = [
  "nodetool-retry",
  "strip-flush-before-fc-fresh-empty",
  "strip-flush-before-fc-fresh-usage",
  "strip-flush-before-fc-spread",
  "text-and-fc-one-chunk",
  "text-fc-text",
  "text-fc-then-answer",
];
const TOOL = ["fc-mid-stream-strip-first", "fc-mid-stream-then-429-loop"];
const LEGS = [...TOOL, ...TWICE].sort();

const oldName = (leg: string, kind: "native" | "oracle") => `${leg}.prog.2.4.0.${kind}.json`;
const read = <T>(dir: URL, name: string) => JSON.parse(readFileSync(new URL(name, dir), "utf8")) as T;
const at = (version: "2.4.0" | "2.5.0", leg: string) =>
  version === "2.4.0"
    ? { o: read<Oracle>(OLD, oldName(leg, "oracle")), natives: read<unknown[]>(OLD, oldName(leg, "native")) }
    : kept250.has(`${leg}.prog.2.5.0.native.json`)
      ? { o: read<Oracle>(KEPT_250, `${leg}.prog.2.5.0.oracle.json`), natives: read<unknown[]>(KEPT_250, `${leg}.prog.2.5.0.native.json`) }
      : { o: read<Oracle>(NOW, `${leg}.prog.oracle.json`), natives: read<unknown[]>(NOW, `${leg}.prog.native.json`) };
const sha16 = (name: string) => createHash("sha256").update(readFileSync(new URL(name, OLD))).digest("hex").slice(0, 16);

describe("adk oracle 2.4.0 fixtures: bytes", () => {
  it("the directory is the nine leg-modes' natives and sidecars, HASHES.txt and expected.json, and each leg is still a leg-mode of fixtures/adk-oracle", () => {
    const want = LEGS.flatMap((l) => [oldName(l, "native"), oldName(l, "oracle")]);
    expect(readdirSync(OLD).sort()).toEqual([...want, "HASHES.txt", "expected.json", "provenance.json"].sort());
    const now = new Set(readdirSync(NOW));
    for (const l of LEGS) expect(now.has(`${l}.prog.oracle.json`) && now.has(`${l}.prog.native.json`), l).toBe(true);
  });

  it("HASHES.txt lists exactly those files, and each file's bytes match it", () => {
    const lines = readFileSync(new URL("HASHES.txt", OLD), "utf8").split("\n").filter((l) => l !== "" && !l.startsWith("#"));
    const pinned: Record<string, string> = {};
    for (const line of lines) {
      const m = /^([0-9a-f]{16}) (\S+)$/.exec(line);
      expect(m, line).not.toBeNull();
      pinned[m![2]!] = m![1]!;
    }
    expect(Object.keys(pinned).sort()).toEqual(LEGS.flatMap((l) => [oldName(l, "native"), oldName(l, "oracle")]).sort());
    for (const [name, h] of Object.entries(pinned)) expect(sha16(name), name).toBe(h);
  });
});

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

describe("adk oracle fixtures: what differs between 2.4.0 and 2.5.0", () => {
  it("with ADK's random values masked, each of the nine 2.4.0 streams differs from its 2.5.0 stream", () => {
    for (const l of LEGS) expect(JSON.stringify(masked(at("2.4.0", l).natives)) === JSON.stringify(masked(at("2.5.0", l).natives)), l).toBe(false);
  });

  it("each 2.4.0 fold's record equals fixtures/adk-oracle-2.4.0/expected.json", () => {
    const want = read<Record<string, FoldRecord>>(OLD, "expected.json");
    const got: Record<string, FoldRecord> = {};
    for (const l of LEGS) {
      const { o, natives } = at("2.4.0", l);
      const { bare, hc } = scoreLeg(o, natives);
      got[`${l}.prog.bare`] = bare;
      got[`${l}.prog.hc`] = hc;
    }
    expect(got).toEqual(want);
  });

  it("seven leg-modes yield two results for one call at 2.4.0: one tool.done, one block, and a clean fold, bare and host-completed, as at 2.5.0", () => {
    for (const l of TWICE) {
      const { o, natives } = at("2.4.0", l);
      const { bare, hc } = scoreLeg(o, natives);
      expect([bare.status, hc.status], `${l} at 2.4.0`).toEqual(["clean", "clean"]);
      for (const host of [false, true]) {
        const events = emit(natives, host, o.threw);
        const second = events.filter((e) => e.type === "content.block" && JSON.stringify(e.block).includes('"raw":{"functionResponse":'));
        expect([events.filter((e) => e.type === "tool.done").length, second.length], `${l} at 2.4.0, host ${host}`).toEqual([1, 1]);
      }
      const now = scoreLeg(at("2.5.0", l).o, at("2.5.0", l).natives);
      expect([now.bare.status, now.hc.status], `${l} at 2.5.0`).toEqual(["clean", "clean"]);
    }
    for (const l of TOOL) {
      for (const v of ["2.4.0", "2.5.0"] as const) {
        const { bare, hc } = scoreLeg(at(v, l).o, at(v, l).natives);
        expect([bare.status, hc.status], `${l} at ${v}`).toEqual(["clean", "clean"]);
      }
    }
  });

  /** The tool and turn-close events of a fold, without ids, seqs or timestamps. */
  const lifecycle = (v: "2.4.0" | "2.5.0", leg: string, hc: boolean) => {
    const { o, natives } = at(v, leg);
    return emit(natives, hc, o.threw).flatMap((e: AgEvent) => {
      const x = e as AgEvent & Record<string, unknown>;
      if (e.type === "tool.start") return [`tool.start ${String(x["toolCallId"])}`];
      if (e.type === "tool.done") return [`tool.done ${String(x["toolCallId"])} ${String(x["outcome"])}`];
      if (e.type === "turn.done") return [`turn.done ${(x["outcome"] as { type: string }).type}`];
      if (e.type === "turn.abort") return [`turn.abort ${String(x["reason"])}`];
      if (e.type === "turn.error") return [`turn.error ${String(x["code"])}`];
      return [];
    });
  };

  it("fc-mid-stream-strip-first: the partial call runs and closes at 2.4.0; at 2.5.0 it opens and never closes, under a success close with host completion", () => {
    const l = "fc-mid-stream-strip-first";
    expect(lifecycle("2.4.0", l, false)).toEqual(["tool.start c1", "tool.done c1 ok", "turn.abort stream-truncated"]);
    expect(lifecycle("2.4.0", l, true)).toEqual(["tool.start c1", "tool.done c1 ok", "turn.done success"]);
    expect(lifecycle("2.5.0", l, false)).toEqual(["tool.start c1", "turn.abort stream-truncated"]);
    expect(lifecycle("2.5.0", l, true)).toEqual(["tool.start c1", "turn.done success"]);
  });

  it("fc-mid-stream-then-429-loop: the partial call runs and closes at 2.4.0 before ADK's own error; at 2.5.0 it opens and never closes, and the 429 closes the turn", () => {
    const l = "fc-mid-stream-then-429-loop";
    for (const hc of [false, true]) {
      expect(lifecycle("2.4.0", l, hc), `hc ${hc}`).toEqual(["tool.start c1", "tool.done c1 ok", "turn.error Error"]);
      expect(lifecycle("2.5.0", l, hc), `hc ${hc}`).toEqual(["tool.start c1", "turn.error 429"]);
    }
  });
});
