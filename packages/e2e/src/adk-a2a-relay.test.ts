/**
 * The relayed A2A Message fixtures (fixtures/adk-a2a-relay, FIXTURES.md):
 * a remote peer's stream as @google/adk's RemoteA2AAgent relays it, recorded
 * at 2.4.0 and 2.5.0 by fixtures/adk-a2a-relay/capture.mjs.
 *
 * This file pins the bytes against HASHES.txt and the one member that differs
 * between the two versions. It reads no facet.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(import.meta.dirname, "..", "fixtures", "adk-a2a-relay");
const STREAMS = [
  "agent-adkpartial",
  "agent-adkpartial-replace",
  "agent-after-append-last",
  "agent-after-replace-last",
  "agent-empty",
  "agent-message-task",
  "agent-message-task-hello",
  "agent-message-twice",
  "agent-more",
  "agent-more-parallel",
  "agent-newart",
  "agent-newtext",
  "agent-otherart",
  "agent-othertext",
  "agent-replace",
  "agent-replace-parallel",
  "agent-reseed",
  "agent-same",
  "agent-same-nofinal",
  "agent-same-parallel",
  "agent-status-between",
  "agent-task",
  "agent-task-diverge",
  "agent-task-twice",
  "agent-twoart",
  "citation-chunk",
  "custom-metadata-chunk",
  "custom-metadata-relay-prefix",
  "data-part",
  "data-part-nomsg",
  "end-of-kept",
  "file-final-then-append",
  "file-last-then-append",
  "file-part",
  "file-part-append-marked",
  "file-part-nomsg",
  "marked-append",
  "marked-replace-unequal",
  "marked-task",
  "message-same-append-last",
  "message-tail-append",
  "message-tail-append-last",
  "no-message",
  "otherart-nomsg",
  "replace-last-after-message",
  "replace-last-message-append-last",
  "replace-then-message",
  "restart-after-message",
  "status-after-message",
  "status-between-final",
  "status-last-other-replace",
  "status-task-grown",
  "status-two-tasks",
  "status-user-final",
  "task-append-replace-last",
  "task-clears-aggregation",
  "task-status-append",
  "task-status-final-twice",
  "task-status-then-message",
  "task-status-twice",
  "task-then-append-message",
  "thought-chunk",
  "twin-order",
  "twin-parallel",
  "two-agents-prefix",
  "two-agents-same",
  "two-agents-same-ids",
  "two-artifact-message-replace",
  "two-artifact-tasks",
  "two-artifacts-same-text",
  "two-tasks-append-last",
  "two-tasks-equal-text",
  "two-tasks-one-artifact",
  "user-agent-parallel",
  "user-empty",
  "user-more",
  "user-other",
  "user-replace-last",
  "user-replace-twice",
  "user-same",
] as const;
/** The streams that relay a Message with role user (capture.mjs). */
const RELAYS_USER: readonly string[] = [
  "status-user-final",
  "user-agent-parallel",
  "user-empty",
  "user-more",
  "user-other",
  "user-replace-last",
  "user-replace-twice",
  "user-same",
];
const VERSIONS = ["2.4.0", "2.5.0"] as const;
const sha16 = (name: string) => createHash("sha256").update(readFileSync(join(DIR, name))).digest("hex").slice(0, 16);
type Ev = { author?: string; content?: { role?: string; parts?: unknown[] }; [k: string]: unknown };
const load = (stream: string, version: string) => JSON.parse(readFileSync(join(DIR, `${stream}.${version}.native.json`), "utf8")) as Ev[];

/** HASHES.txt: "<recording> <name> -> <fixture> <name>" per fixture, then "<hash> capture.mjs". */
function hashes(): { fixtures: Record<string, { recording: string; fixture: string }>; capture: string } {
  const lines = readFileSync(join(DIR, "HASHES.txt"), "utf8").split("\n").filter((l) => l !== "" && !l.startsWith("#"));
  const fixtures: Record<string, { recording: string; fixture: string }> = {};
  let capture = "";
  for (const line of lines) {
    const m = /^([0-9a-f]{16}) (\S+) -> ([0-9a-f]{16}) (\S+)$/.exec(line);
    if (m !== null) {
      expect(m[2]).toBe(m[4]);
      fixtures[m[4]!] = { recording: m[1]!, fixture: m[3]! };
      continue;
    }
    const c = /^([0-9a-f]{16}) capture\.mjs$/.exec(line);
    expect(c, line).not.toBeNull();
    capture = c![1]!;
  }
  return { fixtures, capture };
}

describe("adk a2a relay fixtures: bytes", () => {
  it("the fixture set is every stream at both versions, and HASHES.txt lists exactly those files", () => {
    const want = STREAMS.flatMap((s) => VERSIONS.map((v) => `${s}.${v}.native.json`)).sort();
    expect(readdirSync(DIR).filter((f) => f.endsWith(".native.json")).sort()).toEqual(want);
    expect(Object.keys(hashes().fixtures).sort()).toEqual(want);
  });

  it("each fixture's bytes and capture.mjs match HASHES.txt", () => {
    const { fixtures, capture } = hashes();
    for (const [name, h] of Object.entries(fixtures)) expect(sha16(name), name).toBe(h.fixture);
    expect(sha16("capture.mjs")).toBe(capture);
  });
});

/** ADK's random values, masked: each event's own id, invocationId and timestamp, and every UUID-shaped string at any depth (the relayed request's message id and session id). */
const UUID = /^(e-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function uuids(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(uuids);
  if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, uuids(x)]));
  return typeof v === "string" && UUID.test(v) ? "<random>" : v;
}
function masked(events: Ev[]): unknown {
  return events.map((e) => uuids({ ...e, id: "<random>", invocationId: "<random>", timestamp: "<random>" }));
}
/** The paths at which two masked values differ. */
function differing(a: unknown, b: unknown, path = ""): string[] {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return [`${path}.length`];
    return a.flatMap((x, i) => differing(x, b[i], `${path}[${i}]`));
  }
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    return keys.flatMap((k) => differing((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`));
  }
  return a === b ? [] : [path];
}

describe("adk a2a relay fixtures: what differs between 2.4.0 and 2.5.0", () => {
  it("with ADK's random event ids, timestamps and UUIDs masked, the versions differ only in the relayed user Message's author", () => {
    for (const s of STREAMS) {
      const want = RELAYS_USER.includes(s) ? ["[1].author"] : [];
      expect(differing(masked(load(s, "2.4.0")), masked(load(s, "2.5.0"))), s).toEqual(want);
    }
  });

  it("a relayed user Message is authored by the user at 2.4.0 and by the peer agent at 2.5.0; an agent Message is the peer's at both", () => {
    for (const s of RELAYS_USER) {
      expect(load(s, "2.4.0")[1]?.author, s).toBe("user");
      expect(load(s, "2.5.0")[1]?.author, s).toBe("remote_helper");
    }
    for (const s of STREAMS.filter((x) => x.startsWith("agent-"))) for (const v of VERSIONS) expect(load(s, v)[1]?.author, `${s} ${v}`).toBe("remote_helper");
  });

  it("after an agent Message: ADK's art-1 aggregate spans it when art-1 continues, is absent when a replacing last chunk follows, and follows art-2's own event", () => {
    const texts = (s: string, v: string) => load(s, v).map((e) => [e.partial ?? null, (e.content?.parts ?? []).map((p) => (p as { text?: string }).text).join("")]);
    for (const v of VERSIONS) {
      expect(texts("agent-more", v), v).toEqual([[true, "Hel"], [false, "Hel"], [true, "lo"], [false, "Hello"], [null, "Done."]]);
      expect(texts("agent-newtext", v), v).toEqual([[true, "Hel"], [false, "Hel"], [false, "Bye"], [null, "Done."]]);
      expect(texts("agent-otherart", v), v).toEqual([[true, "Hel"], [false, "Hel"], [false, "Bye"], [false, "Hel"], [null, "Done."]]);
      expect(texts("agent-replace", v), v).toEqual([[true, "Hel"], [false, "Hel"], [true, "Bye"], [false, "Bye"], [null, "Done."]]);
      expect(texts("agent-newart", v), v).toEqual([[true, "Hel"], [false, "Hel"], [false, "Bye"], [true, "X"], [false, "Xy"], [null, "Done."]]);
      expect(texts("user-more", v), v).toEqual([[true, "Hel"], [false, "Hel"], [true, "lo"], [false, "Hello"], [null, "Done."]]);
      expect(texts("agent-reseed", v), v).toEqual([[true, "Hel"], [false, "Hel"], [true, "X"], [false, "HelX!"], [null, "Done."]]);
      expect(texts("agent-twoart", v), v).toEqual([[true, "Hel"], [true, "Sky"], [false, "HelSky"], [false, "Hel"], [false, "Sky"], [null, "Done."]]);
    }
  });

  it("a mid-stream Task restating the artifact yields its own event with the restated text, whether it extends or diverges from the streamed text", () => {
    const texts = (s: string, v: string) => load(s, v).map((e) => [e.partial ?? null, (e.content?.parts ?? []).map((p) => (p as { text?: string }).text).join("")]);
    for (const v of VERSIONS) {
      expect(texts("agent-task", v), v).toEqual([[true, "Hel"], [null, "Hel"], [true, "lo"], [null, "Hello"], [null, "Done."]]);
      expect(texts("agent-message-task", v), v).toEqual([[true, "Hel"], [false, "Hel"], [null, "Hel"], [null, "Done."]]);
      expect(texts("agent-task-diverge", v), v).toEqual([[true, "Hel"], [true, "lo"], [null, "Help me"], [null, "Done."]]);
    }
  });

  it("under a ParallelAgent the peer's chunks carry the sub-agent's branch and ADK's aggregate carries none", () => {
    for (const v of VERSIONS) {
      expect(load("agent-same-parallel", v).map((e) => [e.partial ?? null, e["branch"] ?? null]), v).toEqual([
        [true, "fan_out.remote_helper"],
        [false, "fan_out.remote_helper"],
        [false, null],
        [null, "fan_out.remote_helper"],
      ]);
    }
  });

  it("a user or agent Message with no parts yields an event with no content, at both versions", () => {
    for (const v of VERSIONS) for (const s of ["user-empty", "agent-empty"]) expect(Object.hasOwn(load(s, v)[1]!, "content"), `${s} ${v}`).toBe(false);
  });
});
