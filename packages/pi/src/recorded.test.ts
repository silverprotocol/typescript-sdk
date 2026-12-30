/**
 * Replays what a real Pi `Agent` sent its listener (fixtures/agent.json,
 * made by fixtures/record.mjs with Pi's own fake provider or a scripted stream). Every run must fold
 * cleanly, and its events must match fixtures/agent.golden.json exactly.
 *
 * To accept a change: UPDATE_PI_GOLDEN=1 npx vitest run packages/pi, then read the diff.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AgEvent, REQUEST_FAILED, TOOL_FAILED, reduce } from "@silverprotocol/core";
import { createPiNormalizer } from "./index.js";
import type { PiNormalizerOptions } from "./index.js";

interface Push { event: unknown; aborted?: boolean }
const file = (name: string): URL => new URL(`../fixtures/${name}`, import.meta.url);
const { scenes } = JSON.parse(readFileSync(file("agent.json"), "utf8")) as { scenes: { name: string; runs: Push[][] }[] };

function replay(runs: Push[][], options: PiNormalizerOptions = {}): AgEvent[][] {
  return runs.map((pushes, i) => {
    const n = createPiNormalizer({ invokeId: `run${i + 1}`, threadId: "T", ...options });
    return [...pushes.flatMap(({ event, aborted }) => n.push(event, { aborted: aborted === true })), ...n.flush()];
  });
}

/** One line per scene: how each turn closed, then each message with its results. */
function summary(runs: AgEvent[][]): string {
  const { turns, messages } = reduce(runs.flat()).result;
  const closes = turns.map((t) => [t.outcome?.type, t.finishReason].filter(Boolean).join(":"));
  const parts = messages.map((m) => `${m.role}[${m.content.map((b) => (b.type === "tool-result" ? `${b.toolCallId}=${b.outcome}` : b.type === "tool-call" ? `call ${b.toolCallId}` : b.type)).join(" ")}]`);
  return `${closes.join(", ")} | ${parts.join(" ")}`;
}

const EXPECTED: Record<string, string> = {
  "text": "success:stop | assistant[text]",
  "reasoning, text, a tool with progress": "success:stop | assistant[reasoning text call c1] tool[c1=ok] assistant[text]",
  "two tools, the second ends first": "success:stop | assistant[call s call f] tool[f=ok] tool[s=ok] assistant[text]",
  "blocked by a hook": "success:stop | assistant[call c1] tool[c1=error] assistant[text]",
  "refused by a person": "success:stop | assistant[call c1] tool[c1=denied] assistant[text]",
  "refused once, then blocked by policy under the same id": "success:stop | assistant[call c1] tool[c1=denied] assistant[call c1~2] tool[c1~2=error] assistant[text]",
  // The parked call has no result until the second run brings one.
  "parked, then resumed with the result": "paused:paused, success:stop | assistant[call c1] tool[c1=ok] assistant[text]",
  "parked, approved, then run by the host": "paused:paused, success:stop | assistant[call c1] tool[c1=ok] assistant[text]",
  "parked, but a queued message goes on": "success:stop | assistant[call c1] tool[c1=error] assistant[text]",
  "parked, then a hook throws": "paused:paused, error | assistant[call c1] assistant[]",
  "parked, then cancelled": "aborted | assistant[call c1] tool[c1=error]",
  "one call parked beside one that ran": "paused:paused | assistant[call c1 call c2] tool[c2=ok]",
  "one call parked, the other keeps the run going": "success:stop | assistant[call c1 call c2] tool[c2=ok] tool[c1=error] assistant[text]",
  // Pi had not stopped for the answer, so this is not a pause.
  "one call parked, the other keeps the run going, then a hook throws": "error | assistant[call c1 call c2] tool[c2=ok] tool[c1=error] assistant[]",
  "a reply that never streamed": "success:stop | assistant[text]",
  "a reply that never streamed, then a hook throws": "error | assistant[text] assistant[]",
  "an injected message, then a host callback throws": "error | assistant[text] assistant[]",
  "the final text differs from what streamed": "success:stop | assistant[text]",
  "the same id twice, the same text, different structured results": "success:stop | assistant[call c call c~2] tool[c=ok] tool[c~2=ok] assistant[text]",
  "asked, approved while the hook waits": "success:stop | assistant[call c1] tool[c1=ok] assistant[text]",
  "asked, approved, ran, and ended the run": "success:tool_call | assistant[call c1] tool[c1=ok]",
  "parked without an ask": "success:tool_call | assistant[call c1] tool[c1=error]",
  "cancelled mid-text": "aborted | assistant[text]",
  "cancelled, but the tool ignores it and ends the run": "aborted | assistant[call c1] tool[c1=ok]",
  "cancelled after the answer was finished": "success:stop | assistant[text]",
  "provider error": "error | assistant[text]",
  "rejected before any stream event": "error | assistant[]",
  "a hook throws after a streamed failure": "error | assistant[text] assistant[]",
  "a hook throws after a rejected request": "error | assistant[] assistant[]",
  "a host callback throws": "error | assistant[]",
  "a host callback throws between turns": "error | assistant[call c1] tool[c1=ok] assistant[]",
  "steering during a tool": "success:stop | assistant[call c1] tool[c1=ok] assistant[text]",
  "a follow-up": "success:stop | assistant[text] assistant[text]",
  "cut off by length, with a tool call": "success:stop | assistant[call c1] tool[c1=error] assistant[text]",
  "cut off by length": "success:token_limit | assistant[text]",
  "deferred": "success:other | assistant[]",
  "unknown tool": "success:stop | assistant[call c1] tool[c1=error] assistant[text]",
  "custom and injected messages": "success:stop | assistant[text] assistant[text]",
  "messages of the app's own type at three places": "success:stop | assistant[call c1] tool[c1=ok] assistant[text] assistant[text]",
  "the same id in two turns": "success:stop | assistant[call c1] tool[c1=ok] assistant[call c1~2] tool[c1~2=ok] assistant[text]",
  "the same id twice in one message, the second ends first": "success:stop | assistant[call c call c~2] tool[c=ok] tool[c~2=ok] assistant[text]",
  "tools changed": "success:stop | assistant[text]",
  "an earlier listener throws at agent_start": "error | assistant[]",
  "an earlier listener throws at agent_end": "error | assistant[text] assistant[]",
  "a later listener throws at agent_end": "success:stop, error | assistant[text] assistant[]",
  "a later listener throws mid-text": "error | assistant[text] assistant[]",
  // The late results ride the frame carry: a closed turn cannot take them.
  "tool events after agent_end": "error | assistant[call s call f] assistant[]",
};

if (process.env["UPDATE_PI_GOLDEN"] !== undefined) {
  writeFileSync(file("agent.golden.json"), `{\n${scenes.map((s) => `${JSON.stringify(s.name)}:${JSON.stringify(replay(s.runs))}`).join(",\n")}\n}\n`);
}
const golden = JSON.parse(readFileSync(file("agent.golden.json"), "utf8")) as Record<string, unknown>;

const EVERYTHING: PiNormalizerOptions = { carryErrorText: true, carryCost: true, carrySessionSettings: true, carryDiagnostics: true };

describe("recorded runs of the real Agent", () => {
  it("covers every scene", () => {
    expect(scenes.map((s) => s.name).sort()).toEqual(Object.keys(EXPECTED).sort());
    expect(Object.keys(golden).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it.each(scenes)("$name", ({ name, runs }) => {
    const out = replay(runs);
    for (const run of out) {
      expect(run.map((e) => e.seq)).toEqual(run.map((_, i) => i));
      for (const e of run) expect(AgEvent.safeParse(e).success, JSON.stringify(e)).toBe(true);
    }
    expect(reduce(out.flat()).needsResync).toBe(false);
    expect(summary(out)).toBe(EXPECTED[name]);
    expect(JSON.parse(JSON.stringify(out))).toEqual(golden[name]);
  });

  /** Runs where a later event depends on a small fact of an earlier one, made up. */
  const MADE_UP = ((): { name: string; runs: Push[][] }[] => {
    const text = [{ type: "text", text: "x" }];
    const calls = (...ids: string[]) => ({ type: "message_end", message: { role: "assistant", api: "a", provider: "p", model: "m", thinkingLevel: "off", stopReason: "toolUse", content: ids.map((id) => ({ type: "toolCall", id, name: "t", arguments: {} })) } });
    const said = (toolCallId: string, more: object = {}) => ({ type: "message_end", message: { role: "toolResult", toolCallId, toolName: "t", content: text, isError: false, ...more } });
    const begin = (toolCallId: string) => ({ type: "tool_execution_start", toolCallId, toolName: "t", args: {} });
    const end = (toolCallId: string, more: object = {}, result: object = {}) => ({ type: "tool_execution_end", toolCallId, toolName: "t", isError: false, durationMs: 1, result: { content: text, details: {}, ...result }, ...more });
    const ask = (id: string) => ({ type: "__host_ask__", ask: { askId: `ask-${id}`, kind: "approval", toolCallId: id } });
    const parkedEnd = (id: string) => end(id, { isError: true, durationMs: undefined }, { terminate: true });
    const all: { [name: string]: object[] } = {
      "the end of a second call with the id is hidden": [calls("c"), begin("c"), end("c"), said("c"), { type: "turn_start" }, calls("c"), said("c")],
      "a result of the app, then its id again": [said("old"), calls("old"), said("old")],
      "a call asks to stop beside a parked one": [calls("a", "b"), begin("a"), end("a", {}, { terminate: true }), begin("b"), ask("b"), parkedEnd("b"), said("a"), said("b", { isError: true })],
      "a call asks to stop beside a parked one, without an end": [calls("a", "b"), begin("a"), end("a", {}, { terminate: true }), begin("b"), ask("b"), parkedEnd("b")],
      "an unknown member, twice": [{ type: "turn_start", odd: 1 }, { type: "turn_start", odd: { text } }],
      "a refusal of an earlier call that gets no result": [{ type: "__host_denied__", toolCallId: "gone" }, calls("c"), said("c")],
      "a call that may have run": [{ type: "__host_started__", toolCallId: "old" }, said("old", { isError: true })],
      "a refusal of an earlier call": [{ type: "__host_denied__", toolCallId: "old" }, said("old", { isError: true })],
      "an app's own message between": [{ type: "message_start", message: { role: "note", text } }, { type: "message_end", message: { role: "note", text } }, calls("c"), said("c")],
    };
    return Object.entries(all).map(([name, events]) => ({ name, runs: [[{ type: "agent_start" }, { type: "turn_start" }, ...events, ...(name.endsWith("without an end") ? [] : [{ type: "agent_end", messages: [] }])].map((event) => ({ event }))] }));
  })();

  // An event that can't be read makes core rebuild the package from what it kept of the run.
  it("say the same after an event that can't be read, wherever it comes", () => {
    const broken = () => Object.defineProperty({}, "type", { enumerable: true, get() { throw new Error("no"); } });
    for (const options of [{}, { ...EVERYTHING, carryOriginal: true }, { savedMessages: { artifact: ["title"], note: ["text"] } }]) {
      for (const { name, runs } of [...scenes, ...MADE_UP]) {
        for (const [r, pushes] of runs.entries()) {
          const plain = replay([pushes], options)[0]!.map(({ seq: _seq, ...e }) => e);
          for (let at = 1; at <= pushes.length; at++) {
            const [out] = replay([[...pushes.slice(0, at), { event: broken() }, ...pushes.slice(at)]], options);
            const faults = out!.filter((e) => e.type === "error" && e.message === "normalizer error");
            expect(faults, `${name}, run ${r}, after ${at}`).toHaveLength(1);
            expect(out!.filter((e) => e !== faults[0]).map(({ seq: _seq, ...e }) => e), `${name}, run ${r}, after ${at}`).toEqual(plain);
          }
        }
      }
    }
  }, 120_000);

  const of = (name: string) => reduce(replay(scenes.find((s) => s.name === name)!.runs).flat()).result;

  it("keep the usage of a reply that never streamed, and none of an injected message", () => {
    for (const name of ["a reply that never streamed", "a reply that never streamed, then a hook throws"]) {
      expect(of(name).messages[0]!.usage).toMatchObject({ inputTokens: 100 });
      expect(of(name).turns[0]!.usage).toMatchObject({ inputTokens: 100 });
    }
    const injected = of("an injected message, then a host callback throws");
    expect(injected.messages[0]).not.toHaveProperty("usage");
    expect(injected.turns[0]).not.toHaveProperty("usage");
  });

  it("save the messages of a type that the app named, where Pi sent them, and nothing else of them", () => {
    const { runs } = scenes.find((s) => s.name === "messages of the app's own type at three places")!;
    const out = replay(runs, { savedMessages: { artifact: ["title", "url"] }, carryOriginal: true });
    expect(summary(out)).toBe("success:stop | notice[data] assistant[call c1] tool[c1=ok] notice[data] assistant[text] notice[data] assistant[text]");
    const notices = reduce(out.flat()).result.messages.filter((m) => m.role === "notice");
    expect(notices.map((m) => [m.noticeSource, m.content])).toEqual(["in the prompt", "steered", "a follow-up"].map((title) => ["framework", [{ type: "data", name: "artifact", data: { title, url: "https://example.com/plan" } }]]));
    expect(JSON.stringify(out)).not.toMatch(/for nobody|silverprotocol\.frame/);
    expect(JSON.stringify(replay(runs))).toContain("for nobody"); // the control
  });

  it("carry what an approved tool returned for the app, and none of its own record", () => {
    const { messages } = of("parked, approved, then run by the host");
    const [result] = messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result");
    expect(result).toMatchObject({ content: [{ text: "ran after the yes" }], structuredContent: { n: 7 }, _meta: { "silverprotocol/piToolRun": { detailsOmitted: true } } });
    expect(JSON.stringify(messages)).not.toContain('"/p"');
  });

  it("never attach a structured result to a call it may not belong to", () => {
    const name = "the same id twice, the same text, different structured results";
    const results = of(name).messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result");
    for (const r of results) expect(r).not.toHaveProperty("structuredContent");
    const carried = replay(scenes.find((s) => s.name === name)!.runs).flat().filter((e) => e.type.endsWith(".unparsed"));
    expect(carried).toHaveLength(2);
    const matched = of("the same id twice in one message, the second ends first").messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result");
    expect(matched).toMatchObject([{ toolCallId: "c", structuredContent: { x: 1 } }, { toolCallId: "c~2", structuredContent: { x: 2 } }]);
  });

  it("say the same with and without the reasons, except for the texts", () => {
    const FIXED = new Set<string>([REQUEST_FAILED, TOOL_FAILED]);
    /** Two outputs side by side: every difference is a fixed text in the first. */
    const differences = (a: unknown, b: unknown, at = ""): string[] => {
      if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
        return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) => differences((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${at}.${k}`));
      }
      return a === b ? [] : [FIXED.has(a as string) && typeof b === "string" ? "text" : at];
    };
    const found = scenes.flatMap(({ name, runs }) => differences(replay(runs), replay(runs, { carryErrorText: true }), name));
    expect(found.filter((d) => d !== "text")).toEqual([]);
    expect(found.length).toBeGreaterThan(10); // the control: the option does change texts
  });

  it("lose nothing but the cost, the thinking level and diagnostics by default", () => {
    const reasons = scenes.map(({ runs }) => replay(runs, { carryErrorText: true }));
    const everything = scenes.map(({ runs }) => replay(runs, EVERYTHING));
    const without = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (k, x: unknown) => (["costUsd", "cost", "thinkingLevel", "providerThinkingLevel", "diagnostics"].includes(k) ? undefined : x)));
    expect(without(everything)).toEqual(JSON.parse(JSON.stringify(reasons)));
    expect(JSON.stringify(everything).length).toBeGreaterThan(JSON.stringify(reasons).length); // the control
  });

  it("cut off after any event, close what is open and add nothing (SPEC INV-FLUSH)", () => {
    const allowed = /^(text\.end|reasoning\.end|message\.end|step\.done|turn\.abort|turn\.done|ext\.silverprotocol\..+)$/;
    for (const { name, runs } of scenes) {
      for (const pushes of runs) {
        for (let cut = 0; cut <= pushes.length; cut++) {
          const n = createPiNormalizer({ invokeId: "r", threadId: "T" });
          const before = pushes.slice(0, cut).flatMap(({ event, aborted }) => n.push(event, { aborted: aborted === true }));
          const flushed = n.flush();
          const at = `${name}, cut at ${cut}`;
          expect(flushed.map((e) => e.type).filter((t) => !allowed.test(t)), at).toEqual([]);
          for (const e of flushed) if (e.type === "turn.done") expect(e, at).toMatchObject({ outcome: { type: "paused" } });
          const { result, needsResync } = reduce([...before, ...flushed]);
          expect(needsResync, at).toBe(false);
          expect(result.turns.every((t) => t.outcome !== undefined), at).toBe(true);
        }
      }
    }
  });

  it("share no object with a pushed event, so changing one later changes nothing already returned", () => {
    const mutate = (v: unknown, seen = new Set<object>()): void => {
      if (v === null || typeof v !== "object" || seen.has(v)) return;
      seen.add(v);
      for (const x of Object.values(v)) mutate(x, seen);
      if (Array.isArray(v)) v.push("MUTATED");
      else (v as Record<string, unknown>)["__mutated__"] = 1;
    };
    const sample = { a: [{}] };
    mutate(sample);
    expect(JSON.stringify(sample)).toBe('{"a":[{"__mutated__":1},"MUTATED"],"__mutated__":1}');
    for (const { name, runs } of structuredClone(scenes)) {
      for (const pushes of runs) {
        const n = createPiNormalizer({ invokeId: "r", threadId: "T" });
        const out: AgEvent[] = [];
        let before = "[]";
        for (const { event, aborted } of pushes) {
          out.push(...n.push(event, { aborted: aborted === true }));
          before = JSON.stringify(out);
          mutate(event);
          expect(JSON.stringify(out), name).toBe(before);
        }
        out.push(...n.flush());
        expect(JSON.stringify(out), name).not.toContain("MUTATED");
        expect(JSON.stringify(out), name).not.toContain("__mutated__");
      }
    }
  });
});
