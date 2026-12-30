/**
 * OpenAI's own tool search: the call and its result have `call_id: null` and an `id` each. A client sees the result at its
 * search, and the run ends as it did. On the real `@openai/agents` runner with a made-up reply: no key, no network.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Agent, OpenAIProvider, Runner, tool, toolSearchTool } from "@openai/agents";
import { type AgEvent, Reducer, toJsonValue } from "@silverprotocol/core";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const call = (id: string, call_id: string | null = null, execution = "server") => ({ type: "tool_search_call", id, call_id, execution, status: "completed", arguments: { paths: ["crm"] } });
const found = (id: string, name: string, call_id: string | null = null, execution = "server") => ({ type: "tool_search_output", id, call_id, execution, status: "completed", tools: [{ type: "tool_reference", function_name: name }] });
const text = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done", annotations: [] }] };
const pay = { type: "function_call", id: "fc_1", call_id: "call_1", name: "pay", arguments: "{}", status: "completed" };

/** What a client has after a run in which the model gives these replies. */
async function shown(replies: object[][], searchTool = toolSearchTool()) {
  let reply = 0;
  const server = createServer((_, res) => {
    const output = replies[reply++] ?? [];
    const response = { id: `resp_${reply}`, object: "response", status: "completed", output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const e of [
      { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
      ...output.flatMap((item, output_index) => [{ type: "response.output_item.added", output_index, item }, { type: "response.output_item.done", output_index, item }]),
      { type: "response.completed", response },
    ]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.end();
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const { port } = server.address() as AddressInfo;
  const agent = new Agent({
    name: "A",
    model: await new OpenAIProvider({ apiKey: "none", baseURL: `http://127.0.0.1:${port}/v1`, useResponses: true }).getModel("gpt-6.2-sol"),
    tools: [searchTool, tool({ name: "pay", description: "d", parameters: z.object({}), execute: async () => "R" }), tool({ name: "later", description: "d", deferLoading: true, parameters: z.object({}), execute: async () => "R" })],
  });
  const stream = await new Runner({ tracingDisabled: true }).run(agent, "x", { stream: true });
  const n = createOpenaiNormalizer({ invokeId: "i" });
  const client = new Reducer();
  const notes: string[] = [];
  const show = (events: AgEvent[]) => events.forEach((one) => (client.push(one), one.type === "ext.openai.unparsed" && notes.push(String(Reflect.get(one, "name")))));
  for await (const e of stream) show(n.push(toJsonValue(e)));
  await stream.completed;
  await new Promise((closed) => server.close(closed));
  show(n.flush());
  const { messages, turns } = client.result();
  const blocks = messages.flatMap((m) => m.content);
  return {
    lost: client.needsResync,
    calls: blocks.flatMap((b) => (b.type === "tool-call" ? [b.toolCallId] : [])),
    results: blocks.flatMap((b) => (b.type === "tool-result" ? [[b.toolCallId, JSON.stringify(b.content).match(/found_\w+/)?.[0]]] : [])),
    notes,
    ends: turns.map((t) => t.outcome?.type),
  };
}

describe("a search by OpenAI", () => {
  // The reply's own turn, and one for the searches, whose items come after it.
  const ends = ["success", "success"];
  it("one search: its result is at it, and the run ends well", async () => {
    expect(await shown([[call("tsc_1"), found("tso_1", "found_a"), text]])).toEqual({ lost: false, calls: ["tsc_1"], results: [["tsc_1", "found_a"]], notes: [], ends });
  });
  it("two searches, one after the other", async () => {
    expect(await shown([[call("tsc_1"), found("tso_1", "found_a"), call("tsc_2"), found("tso_2", "found_b"), text]])).toEqual({ lost: false, calls: ["tsc_1", "tsc_2"], results: [["tsc_1", "found_a"], ["tsc_2", "found_b"]], notes: [], ends });
  });
  it("two before their results: nothing says which is whose, so no search gets one, a notice says so, and the run ends well", async () => {
    expect(await shown([[call("tsc_1"), call("tsc_2"), found("tso_1", "found_a"), found("tso_2", "found_b"), text]])).toEqual({ lost: false, calls: ["tsc_1", "tsc_2"], results: [], notes: ["tool_search_output_created", "tool_search_output_created"], ends });
  });
  it("after such a pair, a later result may be one of them: it goes to no search either", async () => {
    const { results, ...rest } = await shown([[call("tsc_1"), call("tsc_2"), found("tso_1", "found_a"), call("tsc_3"), found("tso_2", "found_b"), text]]);
    expect(results).toEqual([]);
    expect(rest).toMatchObject({ notes: ["tool_search_output_created", "tool_search_output_created"], ends });
  });
  it("a result with no search before it leaves a notice and no turn of its own; the pair after it stays a pair", async () => {
    expect(await shown([[found("tso_1", "found_a"), text]])).toEqual({ lost: false, calls: [], results: [], notes: ["tool_search_output_created"], ends: ["success"] });
    expect(await shown([[found("tso_1", "found_a"), call("tsc_2"), found("tso_2", "found_b"), text]])).toEqual({ lost: false, calls: ["tsc_2"], results: [["tsc_2", "found_b"]], notes: ["tool_search_output_created"], ends });
  });
  it("a search without a result holds nothing up", async () => {
    expect(await shown([[call("tsc_1"), text]])).toEqual({ lost: false, calls: ["tsc_1"], results: [], notes: [], ends });
  });
  it("a search in each of two replies, and a call that the search made possible", async () => {
    const { calls, results, ...rest } = await shown([[call("tsc_1"), found("tso_1", "found_a"), pay], [call("tsc_2"), found("tso_2", "found_b"), text]]);
    expect(rest).toMatchObject({ lost: false, notes: [] });
    expect(new Set(rest.ends)).toEqual(new Set(["success"]));
    expect(calls.sort()).toEqual(["call_1", "tsc_1", "tsc_2"]);
    expect(results).toHaveLength(3);
    expect(results).toEqual(expect.arrayContaining([["tsc_1", "found_a"], ["call_1", undefined], ["tsc_2", "found_b"]]));
  });
  it("a result with a call id goes to that call only", async () => {
    expect(await shown([[call("tsc_1"), call("tsc_2", "call_ts"), found("tso_2", "found_b", "call_ts"), found("tso_1", "found_a"), text]])).toEqual({ lost: false, calls: ["tsc_1", "call_ts"], results: [["call_ts", "found_b"], ["tsc_1", "found_a"]].sort(), notes: [], ends });
  });
  it("a search that had no result takes none of a later reply", async () => {
    const { results } = await shown([[call("tsc_1"), pay], [call("tsc_2"), found("tso_2", "found_b"), text]]);
    expect(results).toEqual([["call_1", undefined], ["tsc_2", "found_b"]]);
  });
  it("a search that the app runs itself gets its result too, and the run ends well", async () => {
    const own = toolSearchTool({ execution: "client", execute: async () => tool({ name: "found_a", description: "d", parameters: z.object({}), execute: async () => "R" }) });
    const { results, ends: all, lost } = await shown([[call("tsc_1", "call_ts", "client")], [text]], own);
    expect(lost).toBe(false);
    expect(results.map(([id]) => id)).toEqual(["call_ts"]);
    expect(new Set(all)).toEqual(new Set(["success"]));
  });
});
