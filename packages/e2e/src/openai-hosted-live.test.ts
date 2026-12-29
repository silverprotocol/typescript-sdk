/**
 * What OpenAI's real service sends for a hosted MCP call that needs a person's yes (fixtures/openai-hosted-live). The
 * request and the call that a yes releases are two items; only `approval_request_id` joins them.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Reducer } from "@silverprotocol/core";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";

type Item = { type: string; id: string; approval_request_id?: string; status?: string };
type Native = { type: string; data?: { type: string; event?: { type: string; item?: Item } } };
const load = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/openai-hosted-live/${name}.native.json`, import.meta.url), "utf8")) as Native[];
const items = (natives: readonly Native[], event: "added" | "done") => natives.flatMap((n) => (n.data?.event?.type === `response.output_item.${event}` ? [n.data.event.item!] : []));
const stored = (answer: "yes" | "no") => {
  const r = new Reducer();
  for (const invoke of [1, 2]) {
    const n = createOpenaiNormalizer({ invokeId: `run${invoke}` });
    for (const e of [...load(`${answer}.invoke${invoke}`).flatMap((native) => n.push(native)), ...n.flush()]) r.push(e);
  }
  expect(r.needsResync).toBe(false);
  return r.result().messages.flatMap((m) => m.content).flatMap((b) => (b.type === "tool-result" ? [`${b.toolCallId}: ${b.outcome}`] : []));
};

describe("a hosted MCP call behind an approval, recorded live", () => {
  it("the released call names the request from its first event on, and has an id of its own", () => {
    const request = items(load("yes.invoke1"), "done").find((i) => i.type === "mcp_approval_request")!;
    for (const event of ["added", "done"] as const) {
      const [call, ...more] = items(load("yes.invoke2"), event).filter((i) => i.type === "mcp_call");
      expect(more).toEqual([]);
      expect(call!.approval_request_id).toBe(request.id);
      expect(call!.id).not.toBe(request.id);
    }
  });

  it("after a no there is no call, and the tool list isn't sent again", () => {
    expect(items(load("no.invoke2"), "done").map((i) => i.type)).toEqual(["reasoning", "message"]);
    expect(items(load("yes.invoke2"), "done").map((i) => i.type)).toEqual(["mcp_call", "message"]);
  });

  it("every card has its result after both runs", () => {
    expect(stored("yes")).toEqual(["mcpl_2: ok", "mcpr_2: ok", "mcp_1: ok"]);
    expect(stored("no")).toEqual(["mcpl_1: ok", "mcpr_1: denied"]);
  });
});
