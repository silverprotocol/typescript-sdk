// The words of a question are read by core's one rule for them, wherever they go out.
import { describe, expect, it, vi } from "vitest";
import { createVercelNormalizer } from "./index.js";

vi.mock("@silverprotocol/core", async (original) => ({ ...(await original<object>()), publicAskText: (words: string) => words.replaceAll("today", "TODAY") }));

const REASON = "Too much for today.";
const call = { type: "tool-call" as const, toolCallId: "c", toolName: "pay", input: { amount: 5 } };
const run = (...parts: object[]) => {
  const n = createVercelNormalizer();
  const all = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, call, ...parts, { type: "finish-step", finishReason: "tool-calls", usage: {}, response: {} }, { type: "finish", finishReason: "tool-calls", totalUsage: {} }];
  return all.flatMap((part) => n.push(part)) as unknown as { type: string; [k: string]: unknown }[];
};
const request = { type: "tool-approval-request", approvalId: "today", toolCall: call, reason: REASON };

describe("the words of a question", () => {
  it("are the same live, on the paused turn and where the request is repeated; its id stays", () => {
    const events = run(request);
    expect(events.find((e) => e.type === "hitl.ask")).toMatchObject({ askId: "today", reason: "Too much for TODAY." });
    expect(events.find((e) => e.type === "turn.done")!["outcome"]).toMatchObject({ asks: [{ askId: "today", reason: "Too much for TODAY." }] });
    expect(run({ ...request, isAutomatic: true }).find((e) => e.type === "ext.vercel.frame")!["frame"]).toMatchObject({ approvalId: "today", reason: "Too much for TODAY." });
  });
});
