/** The Pi cassette line: the event with the run's signal state, read the same way by replay, capture and census. */
import { describe, expect, it } from "vitest";
import type { AgEvent, JsonValue } from "@silverprotocol/core";
import { createPiNormalizer } from "@silverprotocol/pi";
import { overPiRecords, piEvents, readPiRecord } from "./pi-record.js";
import { extractToolCalls } from "./extract-tools.js";
import { inferFramework, replayNatives } from "./replay.js";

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
    for (const other of [{ type: "__host_ask__", ask: {} }, { event: { type: "x" } }, { event: "x", aborted: true }, null, [], "x"] as JsonValue[]) expect(readPiRecord(other)).toBeUndefined();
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
});
