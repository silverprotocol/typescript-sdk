/**
 * older-schema.test.ts — what a client on an older schema can read, and the option `target`.
 *
 * Every recording is replayed, and its events go to two PUBLISHED cores of the older line
 * (schema 1.0.0-draft.8): 0.12.16, an older patch of the line, and the newest, 0.12.24.
 * Their reader skips an event it does not know without a word, so the proof is their schema: each event has to pass, and no member may be one it does not know.
 * That says "readable", not "reads the same": a package accepts an older revision only when
 * the folded result means the same as well.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as oldest from "@silverprotocol/core-draft8";
import * as newest from "@silverprotocol/core-draft8-newest";
import { AGJSON_VERSION, toWire, type JsonValue, type Normalizer } from "@silverprotocol/core";
import * as claude from "@silverprotocol/claude-agent-sdk";
import * as openai from "@silverprotocol/openai-agents";
import * as adk from "@silverprotocol/google-adk";
import * as vercel from "@silverprotocol/vercel-ai";
import * as pi from "@silverprotocol/pi";
import { overPiRecords } from "./pi-record.js";
import { replayCassette, splitHostCompleteMarker } from "./replay.js";

const CORPUS = join(import.meta.dirname, "..", "corpus");
const cassettes = (fw: string): string[] => readdirSync(CORPUS).map((d) => join(CORPUS, d, `${fw}.native.json`)).filter((f) => { try { return readFileSync(f).length > 0; } catch { return false; } });
const drive = (n: Normalizer, native: JsonValue[]): JsonValue[] => [...native.flatMap((x) => n.push(x)), ...n.flush()].map((e) => toWire(e));

/** Members of `sent` that the older schema dropped. */
function dropped(sent: JsonValue | undefined, read: JsonValue | undefined, path = ""): string[] {
  if (Array.isArray(sent)) return sent.flatMap((x, i) => dropped(x, Array.isArray(read) ? read[i] : undefined, `${path}[]`));
  if (typeof sent !== "object" || sent === null) return [];
  const got = typeof read === "object" && read !== null && !Array.isArray(read) ? read : {};
  return Object.keys(sent).flatMap((k) => (Object.hasOwn(got, k) ? dropped(sent[k], got[k], `${path}.${k}`) : [`${path}.${k}`]));
}
/** What these cores of the older line cannot read of these events. */
const unread = (events: JsonValue[]): string[] => [...new Set([oldest, newest].flatMap((core) => unreadBy(core as typeof oldest, events)))];
function unreadBy(core: typeof oldest, events: JsonValue[]): string[] {
  const out = events.flatMap((e) => {
    const type = (e as { type: string }).type;
    const r = core.AgEvent.safeParse(e);
    return r.success ? dropped(e, JSON.parse(JSON.stringify(r.data)) as JsonValue).map((m) => `${type}${m}`) : [`${type}: refused`];
  });
  const reader = new core.Reducer();
  for (const e of core.ingestAgEvents(events as never)) reader.push(e);
  if (reader.needsResync) out.push("the reader asks for a reload");
  return out;
}

/** What was added since, which such a client loses without harm: a member of an event that it reads as before, or an event of its own that it skips. Each has to occur in a recording. */
const ADDED: { readonly [fw: string]: readonly string[] } = {
  // Which call started the subagent; the turn that it belongs to is there as before. And how work
  // ended that a call had left running: the call and its own result are there as before.
  claude: ["subagent.start.toolCallId", "tool.late.result: refused"],
  openai: ["subagent.start.toolCallId"], // which call handed over; the nested turn and the handoff are there as before
};

describe("a client on 1.0.0-draft.8", () => {
  for (const fw of ["claude", "openai", "adk", "vercel", "pi"]) {
    it(`${fw}: reads every event of every recording`, async () => {
      const files = cassettes(fw);
      expect(files.length).toBeGreaterThan(5);
      const added = ADDED[fw] ?? [];
      const seen = new Set<string>();
      for (const f of files) {
        const lost = unread((await replayCassette(f)).agjson);
        for (const one of lost) seen.add(one);
        expect(lost.filter((one) => !added.includes(one)), f).toEqual([]);
      }
      expect(added.filter((one) => !seen.has(one))).toEqual([]);
    });
  }

  it("control: an unknown event, member, value or a lost event is found", () => {
    const good: JsonValue[] = [{ type: "turn.start", seq: 0, turnId: "t", threadId: "th" }, { type: "turn.done", seq: 1, turnId: "t", outcome: { type: "paused", asks: [{ askId: "a", kind: "approval" }] }, finishReason: "paused" }];
    expect(unread(good)).toEqual([]);
    expect(unread([good[0]!, { type: "turn.waiting", seq: 1, turnId: "t" }])).toEqual(["turn.waiting: refused"]);
    expect(unread([{ ...(good[0] as object), brandNew: 1 }])).toEqual(["turn.start.brandNew"]);
    expect(unread([good[0]!, JSON.parse(JSON.stringify(good[1]).replace('"kind"', '"brandNew":1,"kind"')) as JsonValue])).toEqual(["turn.done.outcome.asks[].brandNew"]);
    expect(unread([good[0]!, { type: "turn.done", seq: 1, turnId: "t", outcome: { type: "running" }, finishReason: "stop" }])).toEqual(["turn.done: refused"]);
    expect(unread([good[0]!, { ...(good[1] as object), seq: 5 }])).toContain("the reader asks for a reload");
  });
});

describe("the option target", () => {
  const PACKAGES: Array<[string, readonly string[], (o: { invokeId: string; target?: string }) => Normalizer]> = [
    ["claude", claude.ACCEPTED_REVISIONS, claude.createClaudeNormalizer],
    ["openai", openai.ACCEPTED_REVISIONS, openai.createOpenaiNormalizer],
    ["adk", adk.ACCEPTED_REVISIONS, adk.createAdkNormalizer],
    ["vercel", vercel.ACCEPTED_REVISIONS, vercel.createVercelNormalizer],
    ["pi", pi.ACCEPTED_REVISIONS, (o) => overPiRecords(pi.createPiNormalizer(o))],
  ];
  it.each(PACKAGES)("%s: today it accepts its own revision only (that both give the same bytes says little until a second revision is on the list)", (fw, accepted, create) => {
    expect(accepted).toEqual([AGJSON_VERSION]);
    for (const f of cassettes(fw)) {
      const { native } = splitHostCompleteMarker(JSON.parse(readFileSync(f, "utf8")) as JsonValue[]);
      expect(JSON.stringify(drive(create({ invokeId: "x", target: AGJSON_VERSION }), native)), f).toBe(JSON.stringify(drive(create({ invokeId: "x" }), native)));
    }
  });
  it.each(PACKAGES)("%s: anything else throws when the normalizer is created", (_, accepted, create) => {
    for (const target of ["1.0.0-draft.8", "1.0", "", ` ${AGJSON_VERSION}`, AGJSON_VERSION.toUpperCase(), null, 1, {}, [AGJSON_VERSION]]) {
      expect(() => create({ invokeId: "x", target: target as string })).toThrow(expect.objectContaining({ name: "UnsupportedRevisionError", requested: typeof target === "string" ? target : target === null ? "null" : typeof target, accepted }) as Error);
    }
  });

  it("the check in core's README, as printed: no to a package from before the option, and to a revision that is not on the list", () => {
    const readme = readFileSync(join(import.meta.dirname, "..", "..", "core", "README.md"), "utf8");
    const code = /function canEmitFor[\s\S]*?\n\}/.exec(readme)![0].replace("(pkg: object, revision: string): boolean", "(pkg, revision)").replace(/\(pkg as \{[^}]*\}\)/, "pkg");
    const canEmitFor = new Function(`${code}\nreturn canEmitFor;`)() as (pkg: object, revision: string) => boolean;
    expect(canEmitFor({ createOpenaiNormalizer: openai.createOpenaiNormalizer }, AGJSON_VERSION)).toBe(false);
    expect(canEmitFor(openai, "1.0.0-draft.8")).toBe(false);
    expect(canEmitFor(openai, AGJSON_VERSION)).toBe(true);
  });
});
