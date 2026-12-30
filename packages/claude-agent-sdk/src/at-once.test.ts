// A function of the app that is async by mistake: it counts as no answer, and its failure must not end the program.
import type { JsonValue } from "@silverprotocol/core";
import { approvalAskId } from "@silverprotocol/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ClaudeGiven, type ClaudePause, createClaudeInput, createClaudeNormalizer } from "./index.js";

/** The id of the question for the parked call. */
const PARKED = approvalAskId("t1", { pause: "s1", toolName: "mcp__app__pay", arguments: { amount: 5 } });
const failures: unknown[] = [];
const listen = (reason: unknown): void => void failures.push(reason);
beforeEach(() => {
  failures.length = 0;
  process.on("unhandledRejection", listen);
});
afterEach(() => void process.off("unhandledRejection", listen));

/** What an app in JavaScript can pass where the types ask for an answer at once. */
const fails = async (): Promise<never> => {
  throw new Error("late");
};
const late: { [k: string]: (...given: unknown[]) => never } = JSON.parse("{}");
Object.assign(late, { fn: fails });
const { fn = (): never => { throw new Error("no function"); } } = late;
const pause: ClaudePause = { type: "parked", sessionId: "s1", call: { id: "t1", name: "mcp__app__pay", input: { amount: 5 } }, inputIds: ["in1"] };
const yes = (more: { reply?: JsonValue } = {}): ClaudeGiven[] => [{ forInputId: "in1", answers: [{ askId: PARKED, status: "resolved", ...more }] }];
const result = { type: "result", uuid: "u", session_id: "s1", subtype: "success", is_error: false, num_turns: 1, result: "", stop_reason: "tool_deferred", usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, total_cost_usd: 0, permission_denials: [], deferred_tool_use: { id: "t1", name: "mcp__app__pay", input: { amount: 5 } }, inputIds: ["in1"] };
const settled = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("a function of the app that gives a promise", () => {
  it("counts as no answer, and its failure is heard", async () => {
    expect(createClaudeNormalizer({ grantModes: fn, onGrantModesProblem: () => {} }).push(result).find((e) => e.type === "hitl.ask")).not.toHaveProperty("grantModes");
    expect(() => createClaudeInput({ readInput: fn }).answers(pause, yes({ reply: { amount: 7 } }), { started: [] })).toThrow();
    const link = createClaudeInput({ allowLink: fn }).messages([{ id: "m", role: "user", content: [{ type: "image", source: { type: "url", url: "https://example.com/a.png" } }] }]);
    expect(link.native).toEqual([]);
    const { canUseTool } = createClaudeInput().calls({ paused: [pause], remember: () => Promise.resolve(), report: fn });
    expect(await canUseTool("mcp__app__pay", { amount: 5 }, { toolUseID: "t1", signal: new AbortController().signal, requestId: "r" })).toMatchObject({ behavior: "deny" });
    await settled();
    expect(failures).toEqual([]);
  });
});
