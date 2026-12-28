/**
 * The summaries the installed ADK writes of older conversation, by its own compactors with a
 * scripted model, through the facet: one block of type `compaction` for each, without its text, and the answer's
 * text alone in the agent's message.
 */
import { AnchoredContextCompactor, BaseLlm, InMemoryRunner, LlmAgent, LlmEventSummarizer, LlmSummarizer, TokenBasedContextCompactor, createEvent, type BaseContextCompactor, type BaseLlmConnection, type LlmResponse } from "@google/adk";
import { Reducer, toJsonValue, type AgEvent } from "@silverprotocol/core";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { describe, expect, it } from "vitest";

class Says extends BaseLlm {
  constructor(private readonly text: string) {
    super({ model: "scripted" });
  }
  override async *generateContentAsync(): AsyncGenerator<LlmResponse, void> {
    yield { content: { role: "model", parts: [{ text: this.text }] }, turnComplete: true };
  }
  override connect(): Promise<BaseLlmConnection> {
    throw new Error("not a live model");
  }
}
const summarizer = () => new LlmSummarizer({ llm: new Says("The summary.") });
const COMPACTORS: ReadonlyArray<[string, () => BaseContextCompactor]> = [
  ["TokenBasedContextCompactor", () => new TokenBasedContextCompactor({ tokenThreshold: 10, eventRetentionSize: 1, summarizer: summarizer() })],
  ["AnchoredContextCompactor", () => new AnchoredContextCompactor({ tokenThreshold: 10, eventRetentionSize: 1, summarizer: summarizer() })],
];

describe("a summary of ADK's own", () => {
  it.each(COMPACTORS)("%s: one compaction block, and the answer is the agent's", async (_name, compactor) => {
    const runner = new InMemoryRunner({ agent: new LlmAgent({ name: "helper", model: new Says("The answer."), contextCompactors: [compactor()] }), appName: "app" });
    const session = await runner.sessionService.createSession({ appName: "app", userId: "u" });
    for (let i = 0; i < 8; i++)
      await runner.sessionService.appendEvent({ session, event: createEvent({ author: i % 2 === 0 ? "user" : "helper", content: { role: i % 2 === 0 ? "user" : "model", parts: [{ text: `old ${i} ${"word ".repeat(300)}` }] } }) });
    const normalizer = createAdkNormalizer({ hostCompletion: true });
    const events: AgEvent[] = [];
    for await (const event of runner.runAsync({ userId: "u", sessionId: session.id, newMessage: { role: "user", parts: [{ text: "Go on." }] } })) events.push(...normalizer.push(toJsonValue(event)));
    events.push(...normalizer.push({ type: "__host_complete__" }), ...normalizer.flush());
    const reader = new Reducer();
    for (const event of events) reader.push(event);
    const blocks = reader.result().messages.flatMap((message) => message.content);
    expect(blocks.filter((block) => block.type === "compaction")).toEqual([{ type: "compaction" }]);
    expect(blocks.flatMap((block) => (block.type === "text" ? [block.text] : []))).toEqual(["The answer."]);
    expect(JSON.stringify(events)).not.toContain("The summary.");
  });

  it("one made after a run is not in the stream, and the event ADK stored for it is one block", async () => {
    const runner = new InMemoryRunner({
      agent: new LlmAgent({ name: "helper", model: new Says("The answer.") }),
      appName: "app",
      eventsCompactionConfig: { compactionInterval: 1, overlapSize: 0, summarizer: new LlmEventSummarizer({ llm: new Says("The summary.") }) },
    });
    const session = await runner.sessionService.createSession({ appName: "app", userId: "u" });
    const sent: string[] = [];
    for (let i = 0; i < 2; i++)
      for await (const event of runner.runAsync({ userId: "u", sessionId: session.id, newMessage: { role: "user", parts: [{ text: "Go on." }] } })) sent.push(JSON.stringify(event));
    expect(sent.join()).not.toContain("The summary.");
    const stored = await runner.sessionService.getSession({ appName: "app", userId: "u", sessionId: session.id });
    const summary = stored?.events.find((event) => JSON.stringify(event).includes("The summary."));
    expect(summary).toBeDefined();
    const normalizer = createAdkNormalizer({ hostCompletion: true });
    const events = [...normalizer.push(toJsonValue(summary)), ...normalizer.push({ type: "__host_complete__" }), ...normalizer.flush()];
    const reader = new Reducer();
    for (const event of events) reader.push(event);
    expect(reader.result().messages.flatMap((message) => message.content).filter((block) => block.type === "compaction")).toEqual([{ type: "compaction" }]);
    expect(JSON.stringify(events)).not.toContain("The summary.");
  });
});
