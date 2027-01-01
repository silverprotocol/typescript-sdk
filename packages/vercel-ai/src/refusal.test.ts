// The words of a refusal are read by core's rule for a text, wherever they go out.
import { describe, expect, it, vi } from "vitest";
import { createVercelNormalizer } from "./index.js";

vi.mock("@silverprotocol/core", async (original) => ({ ...(await original<object>()), publicErrorText: (text: string) => `${text}#read` }));

const call = { type: "tool-call", toolCallId: "c", toolName: "pay", input: { amount: 5 } };
const run = (answer: object) => {
  const n = createVercelNormalizer();
  const parts = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, call, { type: "tool-approval-response", approvalId: "a", toolCall: call, ...answer }, { type: "tool-output-denied", toolCallId: "c", toolName: "pay" }];
  const events = parts.flatMap((part) => n.push(part)) as unknown as { type: string; [k: string]: unknown }[];
  return { done: events.find((e) => e.type === "tool.done"), frame: events.find((e) => e.type === "ext.vercel.frame")?.["frame"] };
};

describe("the words of a refusal", () => {
  it("go through core's rule in the result and in the answer's frame", () => {
    const { done, frame } = run({ approved: false, reason: "Too much for today." });
    expect(done).toMatchObject({ outcome: "denied", content: [{ type: "text", text: "Too much for today.#read" }] });
    expect(frame).toMatchObject({ approvalId: "a", approved: false, reason: "Too much for today.#read" });
  });
  it("without any, nothing is added", () => {
    const { done, frame } = run({ approved: false });
    expect(done).toMatchObject({ outcome: "denied", content: [] });
    expect(frame).not.toHaveProperty("reason");
  });
});
