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
  "agent-empty",
  "agent-message-task",
  "agent-more",
  "agent-newart",
  "agent-newtext",
  "agent-otherart",
  "agent-replace",
  "agent-reseed",
  "agent-same",
  "agent-same-parallel",
  "agent-task",
  "agent-task-diverge",
  "agent-twoart",
  "no-message",
  "user-empty",
  "user-more",
  "user-other",
  "user-same",
] as const;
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

  it("each fixture is its recording, byte for byte, and capture.mjs is the script HASHES.txt names", () => {
    const { fixtures, capture } = hashes();
    for (const [name, h] of Object.entries(fixtures)) {
      expect(sha16(name), name).toBe(h.fixture);
      expect(h.fixture, name).toBe(h.recording);
    }
    expect(sha16("capture.mjs")).toBe(capture);
  });
});

describe("adk a2a relay fixtures: what differs between 2.4.0 and 2.5.0", () => {
  it("a relayed user Message is authored by the user at 2.4.0 and by the peer agent at 2.5.0; an agent Message is the peer's at both", () => {
    for (const s of ["user-other", "user-same", "user-empty", "user-more"]) {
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
