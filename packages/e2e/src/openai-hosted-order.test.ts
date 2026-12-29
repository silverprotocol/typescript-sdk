/**
 * The card of a call that OpenAI runs stands where the stream announces it, before the text that uses its result, and
 * once: the SDK's `tool_called` run-item comes after the reply and adds nothing (SPEC §8.0 item 20).
 */
import { type AgEvent, Reducer } from "@silverprotocol/core";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { describe, expect, it } from "vitest";

type Json = { [k: string]: unknown };
const raw = (event: Json): Json => ({ type: "raw_model_stream_event", data: { type: "model", event } });
const created = raw({ type: "response.created", response: { id: "r" } });
const search: Json = { type: "web_search_call", id: "h", status: "completed", action: { type: "search", query: "q" } };
const mcp: Json = { type: "mcp_call", id: "h", name: "look", server_label: "docs", arguments: "{}", approval_request_id: null, status: "completed", output: "R", error: null };
const text: Json = { type: "message", id: "m", role: "assistant", content: [{ type: "output_text", text: "Answer" }] };
const announced = (item: Json): Json => raw({ type: "response.output_item.added", output_index: 0, item });
const whole = (item: Json): Json => raw({ type: "response.output_item.done", output_index: 0, item });
const said = [raw({ type: "response.output_item.added", output_index: 1, item: { type: "message", id: "m" } }), raw({ type: "response.output_text.delta", item_id: "m", delta: "Answer" })];
const completed = (...output: Json[]): Json => raw({ type: "response.completed", response: { id: "r", status: "completed", output } });
/** The run-item as the SDK's converter makes it from the API's item. */
const runItem = ({ type, id, status, output, ...own }: Json): Json => ({ type: "run_item_stream_event", name: "tool_called", item: { type: "tool_call_item", rawItem: { type: "hosted_tool_call", ...(id !== undefined ? { id } : {}), name: type, status, ...(typeof output === "string" ? { output } : {}), providerData: { type, status, ...own } } } });
const early = ({ type, id, name, server_label, approval_request_id }: Json): Json => ({ type, id, status: "in_progress", ...(name !== undefined ? { name, server_label, approval_request_id } : {}) });

function run(...natives: Json[]) {
  const n = createOpenaiNormalizer({ invokeId: "i" });
  const pushes = natives.map((e) => n.push(e as never));
  const events: AgEvent[] = [...pushes.flat(), ...n.flush()];
  const reader = new Reducer();
  for (const e of events) reader.push(e);
  expect(reader.needsResync).toBe(false);
  const at = (type: string): number[] => events.flatMap((e, i) => (e.type === type ? [i] : []));
  return { events, at, pushes, stored: reader.result().messages.flatMap((m) => m.content.map((b) => b.type)) };
}

describe.each([["a web search", search], ["a call to a hosted MCP server", mcp]])("%s", (_, item) => {
  it("stands before the text, and the run-item adds nothing", () => {
    const { at, pushes, stored, events } = run(created, announced(early(item)), whole(item), ...said, completed(item, text), runItem(item));
    expect([at("tool.start"), at("tool.done")].map((l) => l.length)).toEqual([1, 1]);
    expect(at("tool.start")[0]).toBeLessThan(at("tool.done")[0]!);
    expect(at("tool.done")[0]).toBeLessThan(at("text.start")[0]!);
    expect(pushes[1]!.some((e) => e.type === "tool.start")).toBe(true);
    expect(pushes.at(-1)!.filter((e) => e.type.startsWith("tool."))).toEqual([]);
    expect(stored).toEqual(["tool-call", "tool-result", "text"]);
    expect(events.at(-1)).toMatchObject({ type: "turn.abort" }); // nobody told the end of the run
  });

  it("without an announcement it opens with the whole item, and says the same", () => {
    const events = (...natives: Json[]) => run(created, ...natives, ...said, completed(item, text), runItem(item)).events.filter((e) => e.type.startsWith("tool.")).map(({ seq: _seq, ...e }) => e);
    expect(events(whole(item))).toEqual(events(announced(early(item)), whole(item)));
  });

  it("cut after the announcement: the call is open, and nobody makes up a result", () => {
    const { at, stored, events } = run(created, announced(early(item)));
    expect([at("tool.start").length, at("tool.done").length]).toEqual([1, 0]);
    expect(stored).toEqual(["tool-call"]);
    expect(events.at(-1)).toMatchObject({ type: "turn.abort", reason: "stream-truncated" });
  });

  it("cut after the whole item: the call has its result", () => {
    expect(run(created, announced(early(item)), whole(item)).stored).toEqual(["tool-call", "tool-result"]);
  });

  it("with the run-item alone, or without an id, the card comes from the run-item, once", () => {
    const { id: _id, ...nameless } = item;
    for (const natives of [[completed(item), runItem(item)], [announced(nameless), whole(nameless), completed(nameless), runItem(nameless)]]) {
      const { at, pushes } = run(created, ...natives);
      expect([at("tool.start").length, at("tool.done").length]).toEqual([1, 1]);
      expect(pushes.at(-1)!.some((e) => e.type === "tool.start")).toBe(true);
    }
  });
});

it("an announcement without a name, or without a word on the approval, waits for the whole item", () => {
  for (const gap of ["name", "server_label", "approval_request_id"]) {
    const { [gap]: _gap, ...short } = early(mcp);
    const { at, pushes, events } = run(created, announced(short), whole(mcp), ...said, completed(mcp, text), runItem(mcp));
    expect(pushes[1]!.some((e) => e.type === "tool.start")).toBe(false);
    expect([at("tool.start").length, at("tool.done").length]).toEqual([1, 1]);
    expect(at("tool.done")[0]).toBeLessThan(at("text.start")[0]!);
    expect(events.find((e) => e.type === "tool.start")).toMatchObject({ name: "look", serverName: "docs" });
  }
});

it("a call names the request that approved it, whichever event says so first", () => {
  const approved = { ...mcp, approval_request_id: "q" };
  const { approval_request_id: _gap, ...silent } = early(approved);
  for (const first of [early(approved), silent]) {
    const { events, at } = run(created, announced(first), whole(approved), ...said, completed(approved, text), runItem(approved));
    expect(events.filter((e) => e.type === "tool.start")).toMatchObject([{ approvalCallId: "q" }]);
    expect(at("tool.done")[0]).toBeLessThan(at("text.start")[0]!);
  }
});

it("two calls and a text between them are stored in the order of the stream", () => {
  const second = { ...search, id: "h2" };
  const { stored } = run(created, announced(early(search)), whole(search), ...said, announced(early(second)), whole(second), completed(search, text, second), runItem(search), runItem(second));
  expect(stored).toEqual(["tool-call", "tool-result", "text", "tool-call", "tool-result"]);
});

it("a request for an approval still waits for its run-item", () => {
  const request: Json = { type: "mcp_approval_request", id: "q", name: "look", server_label: "docs", arguments: "{}" };
  expect(run(created, announced(request), whole(request)).at("tool.start")).toEqual([]);
});
