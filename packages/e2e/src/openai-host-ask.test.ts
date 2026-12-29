/**
 * Questions that the SDK's stream doesn't show, reported by the host as the README says. With the
 * real Agents SDK and a scripted model.
 */
import { describe, expect, it } from "vitest";
import { Agent, run, setTracingDisabled, tool, Usage, type RunToolApprovalItem } from "@openai/agents";
import { AgEvent, Reducer } from "@silverprotocol/core";
import { createOpenaiNormalizer, OPENAI_HOST_ASK } from "@silverprotocol/openai-agents";
import { z } from "zod";

setTracingDisabled(true);

type Item = { [k: string]: unknown };
type Model = Exclude<ConstructorParameters<typeof Agent>[0]["model"], string | undefined>;
const usage = { requests: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2, inputTokensDetails: {}, outputTokensDetails: {} };
const calls = (...ids: string[]): Item[] => ids.map((id) => ({ type: "function_call", id: `fc_${id}`, callId: id, name: id, arguments: id === "sub" ? '{"input":"x"}' : "{}", status: "completed" }));
const says = (text: string): Item[] => [{ type: "message", id: `m_${text}`, role: "assistant", status: "completed", content: [{ type: "output_text", text }] }];
function model(stem: string, ...replies: Item[][]): Model {
  let count = 0;
  const next = () => ({ id: `${stem}${++count}`, output: replies.shift() ?? [], usage });
  return {
    getResponse: () => {
      const { id, output } = next();
      return Promise.resolve({ responseId: id, output, usage: new Usage(usage) });
    },
    async *getStreamedResponse() {
      yield { type: "response_started" };
      yield { type: "response_done", response: next() };
    },
  } as unknown as Model;
}
const gated = (name: string) => tool({ name, description: "d", parameters: z.object({}), needsApproval: true, execute: () => Promise.resolve(`did ${name}`) });
const nested = (...own: string[]) => {
  const inner = new Agent({ name: "Inner", model: model("in", calls("a", "b"), says("inner")), tools: [gated("a"), gated("b")] });
  return new Agent({ name: "A", model: model("r", calls(...own, "sub"), says("done")), tools: [...own.map(gated), inner.asTool({ toolName: "sub", toolDescription: "d" })] });
};
const idOf = ({ rawItem }: RunToolApprovalItem): string => {
  const id: unknown = "callId" in rawItem ? rawItem.callId : rawItem.id;
  return typeof id === "string" ? id : "";
};
const askOf = (id: string) => ({ askId: `approval_${id}`, kind: "approval" as const, toolCallId: id });

/** One run: its events, with every listed question reported, or none. */
async function drive(agent: Agent, input: unknown, invokeId: string, report = true) {
  const stream = await run(agent, input as string, { stream: true });
  const n = createOpenaiNormalizer({ invokeId });
  const events: AgEvent[] = [];
  for await (const e of stream) events.push(...n.push(e as never));
  await stream.completed;
  const open = stream.interruptions.map(idOf);
  if (report) for (const id of open) events.push(...n.push({ type: OPENAI_HOST_ASK, ask: askOf(id) }));
  events.push(...n.flush());
  events.forEach((e, i) => {
    expect(AgEvent.safeParse(e).success).toBe(true);
    expect(e.seq).toBe(i);
  });
  return { stream, events, open };
}
function fold(...runs: AgEvent[][]) {
  const r = new Reducer();
  for (const e of runs.flat()) r.push(e);
  expect(r.needsResync).toBe(false);
  return r.result();
}
const last = (events: AgEvent[]) => fold(events).turns.at(-1)?.outcome;
const asked = (events: AgEvent[]): string[] => events.flatMap((e) => (e.type === "hitl.ask" ? [String(e.askId)] : []));

describe("a question that the host reports", () => {
  it("inside an agent used as a tool: the turn is paused and names both; control: without the report it looks cut off", async () => {
    const { events, open } = await drive(nested(), "x", "i");
    expect(open).toEqual(["a", "b"]);
    expect(last(events)).toEqual({ type: "paused", asks: [askOf("a"), askOf("b")] });
    expect(events.some((e) => e.type === "turn.abort")).toBe(false);
    expect(last((await drive(nested(), "x", "i", false)).events)).toEqual({ type: "aborted", reason: "stream-truncated" });
  });

  it("beside one that the stream shows: one turn names all, and none is asked twice", async () => {
    const { events, open } = await drive(nested("c"), "x", "i");
    expect(open).toHaveLength(3);
    const outcome = last(events);
    expect(outcome).toMatchObject({ type: "paused" });
    expect((outcome as { asks: { askId: string }[] }).asks.map((ask) => ask.askId).sort()).toEqual(open.map((id) => `approval_${id}`).sort());
    expect(asked(events).sort()).toEqual(open.map((id) => `approval_${id}`).sort());
    expect(last((await drive(nested("c"), "x", "i", false)).events)).toEqual({ type: "paused", asks: [askOf("c")] });
  });

  it("a resumed run that answered only one of two", async () => {
    const agent = new Agent({ name: "A", model: model("r", calls("a", "b"), says("done")), tools: [gated("a"), gated("b")] });
    const first = await drive(agent, "x", "i1");
    expect(last(first.events)).toMatchObject({ type: "paused", asks: [{ askId: "approval_a" }, { askId: "approval_b" }] });
    const [a] = first.stream.interruptions;
    first.stream.state.approve(a!);
    const second = await drive(agent, first.stream.state, "i2");
    expect(second.open).toEqual(["b"]);
    const { turns } = fold(first.events, second.events);
    expect(turns.at(-1)?.outcome).toEqual({ type: "paused", asks: [askOf("b")] });
    // Then the other one, and the run ends as usual.
    second.stream.state.approve(second.stream.interruptions[0]!);
    const third = await drive(agent, second.stream.state, "i3");
    expect(third.open).toEqual([]);
    expect(fold(first.events, second.events, third.events).turns.at(-1)?.outcome).toEqual({ type: "success" });
  });

  it("nested, where the resumed run has no event at all: a turn of its own", async () => {
    const agent = nested();
    const first = await drive(agent, "x", "i1");
    first.stream.state.approve(first.stream.interruptions[0]!);
    const second = await drive(agent, first.stream.state, "i2");
    expect(second.open).toEqual(["b"]);
    expect(second.events.map((e) => e.type)).toEqual(["turn.start", "hitl.ask", "turn.done"]);
    expect(fold(first.events, second.events).turns.at(-1)?.outcome).toEqual({ type: "paused", asks: [askOf("b")] });
  });

  it("gives the same questions as a paused turn that the host appends after flush()", async () => {
    const { events, open } = await drive(nested(), "x", "i", false);
    let seq = events.length - 1;
    const asks = open.map(askOf);
    const appended: AgEvent[] = [
      { type: "turn.start", seq: ++seq, turnId: "turn_own", threadId: "openai" },
      ...asks.map((ask): AgEvent => ({ type: "hitl.ask", seq: ++seq, turnId: "turn_own", ...ask })),
      { type: "turn.done", seq: ++seq, turnId: "turn_own", outcome: { type: "paused", asks }, finishReason: "paused" },
    ];
    expect(last([...events, ...appended])).toEqual(last((await drive(nested(), "x", "i")).events));
  });
});

describe("what the host pushes", () => {
  const created = { type: "raw_model_stream_event", data: { type: "model", event: { type: "response.created", response: { id: "r1" } } } };
  const push = (...natives: unknown[]): AgEvent[] => {
    const n = createOpenaiNormalizer({ invokeId: "i" });
    return [...natives.flatMap((e) => n.push(e as never)), ...n.flush()];
  };

  it("on a turn that is still open: its message ends, then the turn is paused", () => {
    expect(push(created, { type: OPENAI_HOST_ASK, ask: askOf("a") }).map((e) => e.type)).toEqual(["turn.start", "message.start", "hitl.ask", "message.end", "turn.done"]);
  });

  it("the same question twice is one", () => {
    const ask = { type: OPENAI_HOST_ASK, ask: askOf("a") };
    expect(asked(push(created, ask, ask))).toEqual(["approval_a"]);
  });

  it("a request that the stream repeats and no round waits for: asked once, and the paused turn names it", () => {
    const repeated = { type: "run_item_stream_event", name: "tool_approval_requested", item: { type: "tool_approval_item", rawItem: { type: "hosted_tool_call", id: "q1", name: "send", providerData: { type: "mcp_approval_request", id: "q1" } } } };
    // The stream alone is enough, also when the app says that the run has returned: an open question is no success.
    for (const end of [[], [{ type: "__host_complete__", result: "" }]]) expect(last(push(created, repeated, ...end))).toEqual({ type: "paused", asks: [askOf("q1")] });
    expect(last(push(created))).toMatchObject({ type: "aborted" }); // the control
    const events = push(created, repeated, { type: OPENAI_HOST_ASK, ask: askOf("q1") });
    expect(asked(events)).toEqual(["approval_q1"]);
    expect(last(events)).toEqual({ type: "paused", asks: [askOf("q1")] });
  });

  it("an ask that is none leaves a notice, and the turn closes as before", () => {
    for (const wrong of [{}, { ask: {} }, { ask: { askId: 1, kind: "approval" } }, { ask: { askId: "a", kind: "odd" } }]) {
      const events = push(created, { type: OPENAI_HOST_ASK, ...wrong });
      expect(events.find((e) => e.type === "ext.openai.unparsed")).toMatchObject({ unit: "event", reason: "malformed", name: OPENAI_HOST_ASK });
      expect(events.filter((e) => e.type === "error")).toHaveLength(0);
      expect(last(events)).toMatchObject({ type: "aborted" });
    }
  });

  it("a stop after it ends it", () => {
    expect(last(push(created, { type: OPENAI_HOST_ASK, ask: askOf("a") }, { type: "__host_cancelled__" }))).toMatchObject({ type: "aborted", reason: "cancelled" });
  });
});

describe("the address of a question that the app reports", () => {
  const push = (ask: Item) => {
    const n = createOpenaiNormalizer({ invokeId: "i", hostCompletion: true });
    const events = [...n.push({ type: OPENAI_HOST_ASK, ask } as never), ...n.flush()];
    for (const e of events) AgEvent.parse(e);
    const reducer = new Reducer();
    for (const e of events) reducer.push(e);
    const [turn] = reducer.result().turns;
    return { all: JSON.stringify(events), ask: events.find((e) => e.type === "hitl.ask"), stored: turn?.outcome?.type === "paused" ? turn.outcome.asks : undefined };
  };

  it("goes out as a web address, with all that is beside it as it is", () => {
    for (const url of ["https://x.example/form?id=1#a", "http://localhost:3000/", "HTTPS://x.example/@me", "https://x.example/?next=a:b@c"]) {
      const ask = { askId: "q", kind: "url", url, message: `Open ${url}`, metadata: { url, n: 1 } };
      expect(push(ask)).toMatchObject({ ask, stored: [ask] });
    }
  });

  it("any other address stands nowhere, live or stored, and the question is asked", () => {
    for (const url of ["https://user:pw@x.example/a", "HTTPS://user:pw@X.example/a", "https://user@x.example/a", "https://:pw@x.example/", "javascript:alert(1)", "java\nscript:alert(1)", "data:text/html,x", "file:///etc/hosts", "myapp://open"]) {
      const { all, ask, stored } = push({ askId: "q", kind: "url", url, toolCallId: "c", message: `Open ${url} now`, metadata: { as: new URL(url).href, deep: [{ text: `see ${url}` }], n: 1 }, authConfig: { scheme: "oauth2", authorizationUrl: url }, choices: [{ id: "a", label: url }] });
      for (const form of [url, new URL(url).href]) expect(all).not.toContain(JSON.stringify(form).slice(1, -1));
      const left = { askId: "q", kind: "url", toolCallId: "c", message: "Open [removed] now", metadata: { as: "[removed]", deep: [{ text: "see [removed]" }], n: 1 }, authConfig: { scheme: "oauth2", authorizationUrl: "[removed]" }, choices: [{ id: "a", label: "[removed]" }] };
      expect(stored).toEqual([left]);
      expect(ask).toMatchObject(left);
      expect(ask).not.toHaveProperty("url");
    }
  });

  it("one that is no address is left out, and cuts no word up", () => {
    for (const url of ["", "a", "/", "/login", "//x.example/a"]) {
      expect(push({ askId: "q", kind: "url", url, message: "See a map and/or /login/help" }).stored).toEqual([{ askId: "q", kind: "url", message: "See a map and/or /login/help" }]);
    }
  });

  it("the ids stay as they are: an answer is found by them", () => {
    const url = "https://user:pw@x.example/a";
    expect(push({ askId: url, kind: "url", url, toolCallId: url }).stored).toEqual([{ askId: url, kind: "url", toolCallId: url }]);
  });
});
