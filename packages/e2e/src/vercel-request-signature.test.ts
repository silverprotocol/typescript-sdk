/**
 * The `signature` that the AI SDK puts on an approval request is a credential: no event holds it, and neither
 * does the stored record. An app that keeps the SDK's own messages can still answer. The real `streamText` runs
 * here, with a scripted model.
 */
import { describe, expect, it } from "vitest";
import { jsonSchema, streamText, tool, type LanguageModel, type ModelMessage } from "ai";
import { Reducer, type AgEvent } from "@silverprotocol/core";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";

type Part = { type: string; [k: string]: unknown };
const COUNTS = { inputTokens: { total: 1 }, outputTokens: { total: 1 } };
const finish = (unified: string): Part => ({ type: "finish", finishReason: { unified, raw: unified }, usage: COUNTS });
const CALL: Part[] = [{ type: "tool-call", toolCallId: "c1", toolName: "remove", input: '{"file":"a"}' }, finish("tool-calls")];
const TEXT: Part[] = [{ type: "text-start", id: "0" }, { type: "text-delta", id: "0", delta: "ok" }, { type: "text-end", id: "0" }, finish("stop")];
/** A model that gives these answers, one for each request. */
const scripted = (...answers: Part[][]): LanguageModel => ({
  specificationVersion: "v3",
  provider: "scripted",
  modelId: "none",
  supportedUrls: {},
  doGenerate: () => Promise.reject(new Error("not used")),
  doStream: () => Promise.resolve({ stream: new ReadableStream({
    start(c) {
      for (const part of [{ type: "stream-start", warnings: [] }, ...(answers.shift() ?? [])]) c.enqueue(part);
      c.close();
    },
  }) }),
}) as unknown as LanguageModel;

const QUESTION: ModelMessage = { role: "user", content: "remove it" };
async function run(model: LanguageModel, messages: ModelMessage[], policy: "ask" | "approved" = "ask") {
  let ran = 0;
  const errors: unknown[] = [];
  const result = streamText({
    model, messages, maxRetries: 0,
    experimental_toolApprovalSecret: "a secret of this test, of 32 bytes or more",
    tools: { remove: tool({ inputSchema: jsonSchema<{ file: string }>({ type: "object", properties: { file: { type: "string" } } }), needsApproval: policy === "ask", execute: () => Promise.resolve(`done ${++ran}`) }) },
    ...(policy === "approved" ? { toolApproval: { remove: "approved" as const } } : {}),
    onError: ({ error }) => void errors.push(error),
  });
  const parts: Part[] = [];
  for await (const part of result.fullStream) parts.push(part as Part);
  return { parts, errors, ran: () => ran, messages: await result.responseMessages };
}
const read = (parts: Part[]) => {
  const n = createVercelNormalizer({ invokeId: "signature" });
  const events: AgEvent[] = [...parts.flatMap((p) => n.push(p)), ...n.flush()];
  const fold = new Reducer();
  for (const e of events) fold.push(e);
  return { events, record: fold.result() };
};
const request = (parts: Part[]) => parts.find((p) => p.type === "tool-approval-request");
/** Where the text is: the types of the events that hold it, and `record` if the fold does. */
const placesOf = (text: string, parts: Part[]): string[] => {
  const { events, record } = read(parts);
  return [...events.filter((e) => JSON.stringify(e).includes(text)).map((e) => e.type), ...(JSON.stringify(record).includes(text) ? ["record"] : [])];
};

describe("the signature of an approval request", () => {
  it.each(["ask", "approved"] as const)("the SDK's stream has one, our events and the record do not (%s)", async (policy) => {
    const { parts } = await run(scripted(CALL, TEXT), [QUESTION], policy);
    const signature = request(parts)?.["signature"];
    if (typeof signature !== "string") throw new Error("the SDK signed nothing, so this test shows nothing");
    expect(placesOf(signature, parts)).toEqual([]);
    // The search finds what the events do hold.
    expect(placesOf("c1", parts)).toEqual(expect.arrayContaining(["tool.start", "record"]));
  });

  const REQUEST: Part = { type: "tool-approval-request", approvalId: "ap", toolCall: { type: "tool-call", toolCallId: "c1", toolName: "remove", input: {} }, signature: "PLANTED" };
  it.each<[string, Part[]]>([
    ["a request", [REQUEST]],
    ["one that comes twice", [REQUEST, REQUEST]],
    ["one that is answered already", [{ ...REQUEST, isAutomatic: true }]],
    ["one for a tool the provider runs", [{ ...REQUEST, toolCall: { ...(REQUEST["toolCall"] as Part), providerExecuted: true } }]],
    ["one without an id", [{ ...REQUEST, approvalId: undefined }]],
    ["one with an empty id", [{ ...REQUEST, approvalId: "" }]],
    ["one with an id that is no string", [{ ...REQUEST, approvalId: 5 }]],
    ["one without a call", [{ ...REQUEST, toolCall: undefined }]],
    ["one whose signature is no string", [{ ...REQUEST, signature: { value: "PLANTED" } }]],
  ])("a planted one is in no event and not in the record: %s", (_name, requests) => {
    const parts = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, REQUEST["toolCall"] as Part, ...requests, { type: "finish", finishReason: "tool-calls", totalUsage: {} }];
    expect(placesOf("PLANTED", parts)).toEqual([]);
  });

  it.each([true, false])("an app that keeps the SDK's own messages can answer: approved %s", async (approved) => {
    const asked = await run(scripted(CALL), [QUESTION]);
    const ask = read(asked.parts).events.flatMap((e) => (e.type === "hitl.ask" ? [e] : []))[0]!;
    const stored = JSON.parse(JSON.stringify([QUESTION, ...asked.messages])) as ModelMessage[];
    const answered = await run(scripted(TEXT), [...stored, { role: "tool", content: [{ type: "tool-approval-response", approvalId: ask.askId as string, approved }] }]);
    expect(answered.errors).toEqual([]);
    expect(answered.ran()).toBe(approved ? 1 : 0);
    expect(read(answered.parts).events.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "success" } });
  });
});
