/**
 * The google-adk engine fixtures whose streams differ between @google/adk 2.5.0 and 2.6.0, outside the oracle set
 * (adk-oracle-2.5.0.test.ts covers that one).
 *
 * The 2.6.0 stream of a run is the one fixtures/<set>-2.6.0 keeps, if it changed again at 2.7.0, else the live one in
 * fixtures/<set> (adk-engine-2.6.0.test.ts covers what changed at 2.7.0). With ADK's random ids and timestamps masked, the runs listed in each
 * fixtures/<set>-2.5.0/HASHES.txt differ from their 2.5.0 streams; every other run is the same at both.
 * fixtures/<set>-2.5.0 keeps those runs as the generator wrote them at 2.5.0, byte for byte. The generators neither
 * write nor delete those directories; adk-error's and adk-pause's tests fold them beside the live streams.
 *
 * Two engine changes account for every difference:
 * - from 2.6.0 an agent stops at its own signalled pause (a credential, confirmation or input request): to 2.5.0 a
 *   content-less usage report closing the pausing step made ADK run the model again;
 * - from 2.6.0 an in-band error that ends a step with tool calls ends the agent's run: to 2.5.0 ADK ran a further
 *   model step.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const FIXTURES = new URL("../fixtures/", import.meta.url);
const SETS = ["adk-error", "adk-pause", "adk-p124"] as const;

type Native = Record<string, unknown> & { errorCode?: string; partial?: boolean; content?: { parts?: Array<Record<string, unknown>> }; actions?: Record<string, unknown> };
const dirOf = (set: string, kept: boolean) => new URL(`${set}${kept ? "-2.5.0" : ""}/`, FIXTURES);
const read = (dir: URL, name: string): Native[] => JSON.parse(readFileSync(new URL(name, dir), "utf8")) as Native[];

/** The files a set's HASHES.txt pins, with their hashes. */
function pinned(set: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(new URL("HASHES.txt", dirOf(set, true)), "utf8").split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const m = /^([0-9a-f]{16}) (\S+)$/.exec(line);
    if (m === null) throw new Error(`${set}-2.5.0/HASHES.txt: ${line}`);
    out[m[2]!] = m[1]!;
  }
  return out;
}
const liveName = (kept: string) => kept.replace(".2.5.0.", ".");
/** The run's 2.6.0 stream. */
function at260(set: string, kept: string): Native[] {
  const dir = new URL(`${set}-2.6.0/`, FIXTURES);
  const name = kept.replace(".2.5.0.", ".2.6.0.");
  return readdirSync(dir).includes(name) ? read(dir, name) : read(dirOf(set, false), liveName(kept));
}

/** ADK's random values, masked: each event's id, invocationId and timestamp, and UUID-shaped strings at any depth,
 *  in keys too (ADK keys auth configs and tool confirmations by call id). */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
function masked(v: unknown, key?: string): unknown {
  if (Array.isArray(v)) return v.map((x) => masked(x));
  if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k.replace(UUID, "<uuid>"), masked(x, k)]));
  if (key === "id" || key === "invocationId" || key === "timestamp") return "<random>";
  return typeof v === "string" ? v.replace(UUID, "<uuid>") : v;
}

describe("adk engine 2.5.0 fixtures: bytes", () => {
  for (const set of SETS) {
    it(`${set}-2.5.0 is its pinned files and HASHES.txt, each file is still a run of fixtures/${set}, and each file's bytes match`, () => {
      const pins = pinned(set);
      const names = Object.keys(pins);
      expect(names.length, set).toBeGreaterThan(0);
      expect(readdirSync(dirOf(set, true)).sort(), set).toEqual([...names, "HASHES.txt", "provenance.json"].sort());
      const live = new Set(readdirSync(dirOf(set, false)));
      for (const n of names) {
        expect(n, set).toMatch(/\.2\.5\.0\.native\.json$/);
        expect(live.has(liveName(n)), `${set}/${n}`).toBe(true);
        expect(createHash("sha256").update(readFileSync(new URL(n, dirOf(set, true)))).digest("hex").slice(0, 16), `${set}/${n}`).toBe(pins[n]);
      }
    });
  }
});

describe("adk engine fixtures: what differs between 2.5.0 and 2.6.0", () => {
  it("the 2.6.0 streams read from the kept sets are the runs that changed at both versions", () => {
    const again = SETS.flatMap((set) => Object.keys(pinned(set)).filter((n) => readdirSync(new URL(`${set}-2.6.0/`, FIXTURES)).includes(n.replace(".2.5.0.", ".2.6.0."))).map((n) => `${set}/${n.replace(".2.5.0.native.json", "")}`));
    expect(again).toEqual([
      "adk-error/credential-pause-stream-throw-then-rerun.sse",
      "adk-error/credential-pause-usage-report-then-429.sse",
      "adk-error/sequential-429-then-credential.sse",
      "adk-error/sequential-429-then-request-input.sse",
      "adk-error/sequential-credential-pause-then-429.sse",
      "adk-pause/after-pause-sse-credential",
      "adk-p124/sse-seq-credential-strip.1",
      "adk-p124/sse-seq-credential-strip.2",
    ]);
  });

  it("with ADK's random values masked, each kept 2.5.0 stream differs from its 2.6.0 stream, and has more events", () => {
    for (const set of SETS)
      for (const n of Object.keys(pinned(set))) {
        const old = read(dirOf(set, true), n);
        const now = at260(set, n);
        expect(JSON.stringify(masked(old)) === JSON.stringify(masked(now)), `${set}/${n}`).toBe(false);
        expect(old.length, `${set}/${n}`).toBeGreaterThan(now.length);
      }
  });

  const isError = (e: Native) => e.errorCode !== undefined;
  const hasText = (e: Native) => (e.content?.parts ?? []).some((p) => typeof p["text"] === "string" && p["text"] !== "");

  it("an agent stops at its signalled pause: credential-pause-usage-report-then-429 met a rate-limit error after the pause's usage report at 2.5.0; at 2.6.0 the usage report ends the run", () => {
    const n = "credential-pause-usage-report-then-429.sse.2.5.0.native.json";
    const old = read(dirOf("adk-error", true), n);
    const now = at260("adk-error", n);
    expect(old.some((e) => e.errorCode === "429")).toBe(true);
    expect(now.some(isError)).toBe(false);
    expect(now.at(-1)?.content?.parts ?? []).toEqual([]);
    expect(now.at(-1)?.usageMetadata).toBeDefined();
  });

  it("an in-band error ending a step with tool calls ends the agent's run: credential-step-tool-throw-then-rerun answered after the error at 2.5.0; at 2.6.0 the error is the last event", () => {
    for (const mode of ["none", "sse"]) {
      const n = `credential-step-tool-throw-then-rerun.${mode}.2.5.0.native.json`;
      const old = read(dirOf("adk-error", true), n);
      const now = at260("adk-error", n);
      const at = old.findIndex(isError);
      expect(at, n).toBeGreaterThanOrEqual(0);
      expect(old.slice(at + 1).some(hasText), n).toBe(true);
      expect(now.findIndex(isError), n).toBe(now.length - 1);
    }
  });
});
