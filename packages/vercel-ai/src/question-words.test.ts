// The words of a question are read by core's one rule for them, wherever they go out.
import { describe, expect, it, vi } from "vitest";
import { NOT_ALL_SHOWN } from "@silverprotocol/core";
import { createVercelInput, createVercelNormalizer } from "./index.js";

vi.mock("@silverprotocol/core", async (original) => ({ ...(await original<object>()), publicAskText: (words: string) => words.replaceAll("today", "TODAY"), publicAskSchema: (schema: object) => ({ ...schema, title: "read" }) }));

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
  it("so are those of a stored question, the store stays as it was, and an answer still fits", () => {
    const messages = [{ role: "user" as const, content: "x" }, { role: "assistant" as const, content: [call, { type: "tool-approval-request", approvalId: "today", toolCallId: "c", reason: REASON }] }];
    const before = JSON.stringify(messages);
    const input = createVercelInput();
    expect(input.openAsks({ messages })[0]!.ask).toMatchObject({ askId: "today", reason: "Too much for TODAY." });
    const { native } = input.answers({ messages }, [{ answers: [{ askId: "today", status: "resolved" }] }], { started: [] });
    expect(JSON.stringify(native.messages)).toContain(REASON);
    expect(JSON.stringify(messages)).toBe(before);
  });
  it("arguments that a person changed stand in the question; if something is taken out there, it says so", () => {
    const input = createVercelInput({ checkEdit: (_, given) => given });
    const messages = [{ role: "user" as const, content: "x" }, { role: "assistant" as const, content: [call, { type: "tool-approval-request", approvalId: "a", toolCallId: "c" }] }];
    const asked = (note: string) => input.openAsks({ messages: input.answers({ messages }, [{ answers: [{ askId: "a", status: "resolved", reply: { note } }] }], { started: [] }).native.messages })[0]!.ask.message;
    expect(asked("now")).toBe('{"note":"now"}');
    expect(asked("today")).toBe(`{"note":"TODAY"}\n${NOT_ALL_SHOWN}`);
  });
  it("and those of a tool that only asks", () => {
    const n = createVercelNormalizer({ questionTools: { pay: () => ({ message: REASON }) } });
    const events = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, call, { type: "finish-step", finishReason: "tool-calls", usage: {}, response: {} }, { type: "finish", finishReason: "tool-calls", totalUsage: {} }].flatMap((part) => n.push(part));
    expect(events.find((e) => e.type === "hitl.ask")).toMatchObject({ message: "Too much for TODAY." });
  });
  it("what its form says is read by core's rule for forms, live and in the store", () => {
    const questionTools = { pay: () => ({ message: "When?", schema: { type: "object", title: "Day" } }) };
    const n = createVercelNormalizer({ questionTools });
    const events = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, call, { type: "finish-step", finishReason: "tool-calls", usage: {}, response: {} }, { type: "finish", finishReason: "tool-calls", totalUsage: {} }].flatMap((part) => n.push(part));
    expect(events.find((e) => e.type === "hitl.ask")).toMatchObject({ schema: { type: "object", title: "read" } });
    const messages = [{ role: "user" as const, content: "x" }, { role: "assistant" as const, content: [call] }];
    expect(createVercelInput({ questionTools }).openAsks({ messages })[0]!.ask).toMatchObject({ schema: { type: "object", title: "read" } });
  });
});
