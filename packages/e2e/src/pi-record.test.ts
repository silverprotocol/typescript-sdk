/** The Pi cassette line: the event with the run's signal state, read the same way by replay, capture and census. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgEvent, JsonValue } from "@silverprotocol/core";
import { createPiNormalizer } from "@silverprotocol/pi";
import { overPiRecords, piCensusEvents, piEvents, readPiRecord } from "./pi-record.js";
import { extractToolCalls } from "./extract-tools.js";
import { census } from "./census.js";
import { inferFramework, loadTriage, replayNatives } from "./replay.js";
import { Scenario } from "./scenario.js";

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const reply = { role: "assistant", content: [{ type: "text", text: "hi" }], api: "a", provider: "p", model: "m", usage, stopReason: "stop", timestamp: 1 };
const line = (event: { [k: string]: JsonValue }, aborted = false): JsonValue => ({ event, aborted });
const cut = { ...reply, stopReason: "error", errorMessage: "stopped" };
/** A reply that ends in an error: Pi writes the same events for a failure and for some cancelled calls. */
const failed = (aborted: boolean): JsonValue[] => [
  line({ type: "agent_start" }),
  line({ type: "turn_start" }),
  line({ type: "message_start", message: cut }),
  line({ type: "message_end", message: cut }, aborted),
  line({ type: "agent_end", messages: [cut] }, aborted),
];
const run = (aborted: boolean): JsonValue[] => [
  line({ type: "agent_start" }),
  line({ type: "turn_start" }),
  line({ type: "message_start", message: reply }),
  line({ type: "message_end", message: reply }),
  line({ type: "tool_execution_start", toolCallId: "c", toolName: "echo", args: {} }, aborted),
  line({ type: "agent_end", messages: [reply] }, aborted),
];

describe("a Pi cassette line", () => {
  it("is an event with a boolean beside it; anything else is a host signal, kept as it is", () => {
    expect(readPiRecord(line({ type: "agent_start" }, true))).toEqual({ event: { type: "agent_start" }, aborted: true });
    for (const other of [{ type: "__host_ask__", ask: {} }, { event: { type: "x" } }, { event: "x", aborted: true }, { event: {}, aborted: true, extra: 1 }, null, [], "x"] as JsonValue[]) expect(readPiRecord(other)).toBeUndefined();
    const pushed: unknown[] = [];
    const n = overPiRecords({ push: (native: unknown, signal?: { readonly aborted: boolean }): AgEvent[] => (pushed.push([native, signal?.aborted]), []), flush: () => [] });
    const host = { type: "__host_ask__", ask: { askId: "a" } };
    n.push(line({ type: "agent_start" }, true));
    n.push(host);
    expect(pushed).toEqual([[{ type: "agent_start" }, true], [host, undefined]]);
  });

  it("the census and the tool check read the framework's events only", () => {
    const lines = [...run(false), { type: "__host_ask__", ask: {} }];
    expect(piEvents(lines)).toHaveLength(6);
    expect(extractToolCalls(piEvents(lines), "pi")).toEqual(["echo"]);
  });

  it("replay feeds the recorded signal: the same events close differently when the run was cancelled", async () => {
    expect(inferFramework("/x/pi.native.json")).toBe("pi");
    const terminal = async (aborted: boolean) => (await replayNatives(failed(aborted), "pi")).agjson.at(-1);
    expect(await terminal(false)).toMatchObject({ type: "turn.error", turnId: "turn_pi_1" });
    expect(await terminal(true)).toMatchObject({ type: "turn.abort", turnId: "turn_pi_1" });
    expect(createPiNormalizer({ invokeId: "pi" }).flush()).toEqual([]);
  });

  it("the census reads what the facet leaves out under names of its own, and everything else where it was", () => {
    const system = { role: "system", content: "prompt", toolsAdded: [{ name: "t" }] };
    const user = { role: "user", content: "a string prompt" };
    const stopped = { ...reply, stopReason: "aborted", errorMessage: "This operation was aborted" };
    const update = (delta: string): JsonValue => line({ type: "message_update", message: reply, assistantMessageEvent: { type: "text_delta", delta } });
    const events = [line({ type: "message_end", message: system }), line({ type: "message_end", message: user }), line({ type: "message_end", message: stopped }), line({ type: "message_end", message: cut }), update(""), update("x"), line({ type: "agent_end", messages: [system, user, cut, stopped] })];
    const { errorMessage, ...abortedReply } = stopped;
    const apart = { ...abortedReply, abortText: errorMessage };
    expect(piCensusEvents(events)).toEqual([
      { type: "message_end", systemMessage: system },
      { type: "message_end", userMessage: user },
      { type: "message_end", message: apart },
      { type: "message_end", message: cut },
      { type: "message_update", message: reply, assistantMessageEvent: { type: "text_delta" } },
      { type: "message_update", message: reply, assistantMessageEvent: { type: "text_delta", delta: "x" } },
      { type: "agent_end", messages: [cut, apart], userMessages: [user], systemMessages: [system] },
    ]);
  });

  it("the census leaves out a reasoning block's trailing blank line only when Pi's finished text lacks it", () => {
    const update = (e: { [k: string]: JsonValue }): JsonValue => line({ type: "message_update", message: reply, assistantMessageEvent: e });
    const deltas = (es: Array<{ [k: string]: JsonValue }>) => piCensusEvents(es.map(update)).flatMap((e) => (e as { assistantMessageEvent: { delta?: string } }).assistantMessageEvent.delta ?? []);
    const start = { type: "thinking_start" };
    const think = (delta: string) => ({ type: "thinking_delta", delta });
    const end = (content: string) => ({ type: "thinking_end", content });
    const streamed = [start, think("a"), think("\n\n"), think("b"), think("\n\n")];
    expect(deltas([...streamed, end("a\n\nb")])).toEqual(["a", "\n\n", "b"]);
    expect(deltas([...streamed, end("a\n\nb\n\n")])).toEqual(["a", "\n\n", "b", "\n\n"]);
    expect(deltas([...streamed, end("something else")])).toEqual(["a", "\n\n", "b", "\n\n"]);
    expect(deltas(streamed)).toEqual(["a", "\n\n", "b", "\n\n"]); // cancelled: no finished text
    expect(deltas([start, think("a"), think("b"), end("a")])).toEqual(["a", "b"]); // lost words are never excused
    expect(deltas([{ type: "text_delta", delta: "a" }, { type: "text_delta", delta: "\n\n" }])).toEqual(["a", "\n\n"]);
  });

  it("the census reports a trailing blank line of reasoning that is lost although the finished text has it", async () => {
    const native = JSON.parse(readFileSync(join(import.meta.dirname, "..", "corpus", "thinking-haiku55", "pi.native.json"), "utf8")) as JsonValue[];
    const { agjson, report } = await replayNatives(native, "pi");
    expect(report.drops).toEqual([]);
    const without = agjson.filter((e) => !JSON.stringify(e).includes('"delta":"\\n\\n"'));
    expect(without.length).toBe(agjson.length - 1);
    const triage = await loadTriage();
    expect(census({ native: piCensusEvents(native), agjson: without, ...triage, framework: "pi" }).drops.map((d) => d.value)).toEqual(["\n\n"]);
  });

  it("every line of every recording is an event with its signal, and one recording holds a cancelled run", () => {
    const corpus = join(import.meta.dirname, "..", "corpus");
    const files = readdirSync(corpus).map((d) => join(corpus, d, "pi.native.json")).filter((f) => existsSync(f));
    expect(files.length).toBeGreaterThanOrEqual(10);
    const aborted = files.filter((f) => {
      const records = (JSON.parse(readFileSync(f, "utf8")) as JsonValue[]).map(readPiRecord);
      expect(records.every((r) => r !== undefined), f).toBe(true);
      return records.some((r) => r?.aborted === true);
    });
    expect(aborted.length).toBeGreaterThan(0);
  });

  it("a recording holds what its scenario asks for: reasoning, a tool added later, a cancel", () => {
    const root = join(import.meta.dirname, "..");
    const asked = { thinkingLevel: 0, piLateTool: 0, piCancel: 0 };
    for (const name of readdirSync(join(root, "corpus")).filter((d) => existsSync(join(root, "corpus", d, "pi.native.json")))) {
      const scenario = Scenario.parse(JSON.parse(readFileSync(join(root, "scenarios", name, "scenario.json"), "utf8")));
      const lines = JSON.parse(readFileSync(join(root, "corpus", name, "pi.native.json"), "utf8")) as JsonValue[];
      const events = JSON.parse(readFileSync(join(root, "corpus", name, "pi.agjson.json"), "utf8")) as AgEvent[];
      const has = (type: string) => events.some((e) => e.type === type);
      if (scenario.thinkingLevel !== undefined) {
        asked.thinkingLevel++;
        expect(has("reasoning.delta"), `${name}: reasoning`).toBe(true);
      }
      if (scenario.piLateTool !== undefined) {
        asked.piLateTool++;
        expect(has("ext.silverprotocol.system-message-omitted"), `${name}: the added tool's marker`).toBe(true);
      }
      if (scenario.piCancel === true) {
        asked.piCancel++;
        expect(lines.some((l) => readPiRecord(l)?.aborted === true) && has("turn.abort"), `${name}: the cancel`).toBe(true);
      }
    }
    expect(asked).toEqual({ thinkingLevel: 3, piLateTool: 1, piCancel: 1 });
  });
});
