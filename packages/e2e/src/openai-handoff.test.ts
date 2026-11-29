/**
 * A response that asks for two transfers, the first of which fails, over the
 * engine fixture in fixtures/openai-handoff (openai-handoff-fixtures.gen.test.ts:
 * the real @openai/agents `run()` at the e2e pin over a fake Model).
 *
 * What agents-core streams (runner/toolExecution.mjs, executeHandoffCalls):
 * only the first handoff of a step runs, and the later handoff requests are
 * dropped from the step. The first handoff's `onHandoff` throws, and its
 * `errorFunction` builds the transfer's result, which streams as a tool_output
 * stamped `executionStatus: "executed"`. The second call gets no run item of
 * any kind, and a second model call follows.
 *
 * The last block pins what the shipped facet makes of that stream.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AgEvent } from "@silverprotocol/core";
import { Reducer } from "@silverprotocol/core";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";

type Obj = { [k: string]: unknown };
type Native = {
  type?: string;
  name?: string;
  item?: { type?: string; rawItem?: { type?: string; callId?: string; name?: string; output?: unknown }; output?: unknown; executionStatus?: unknown };
  data?: { type?: string; event?: { type?: string; response?: { id?: string; usage?: Obj; output?: { call_id?: string }[] } }; response?: { id?: string; usage?: Obj } };
};

const NAME = "two-transfers-first-fails";
const RAW = readFileSync(new URL(`../fixtures/openai-handoff/${NAME}.native.json`, import.meta.url), "utf8");
const natives = JSON.parse(RAW) as Native[];
const FEEDBACK = "handoff failed: boom";

const runItems = natives.filter((n) => n.type === "run_item_stream_event");
const completed = natives.filter((n) => n.data?.type === "model" && n.data.event?.type === "response.completed");

describe(`openai handoff engine fixture ${NAME}: the stream agents-core produces`, () => {
  it("the fixture's bytes are the pinned run", () => {
    expect(createHash("sha256").update(RAW).digest("hex").slice(0, 16)).toBe("9341276754c5b0ab");
  });

  it("two responses, the first listing both transfer calls, each with its own usage", () => {
    expect(completed.map((n) => n.data?.event?.response?.id)).toEqual(["resp_src", "resp_after"]);
    expect(completed[0]?.data?.event?.response?.output?.map((o) => o.call_id)).toEqual(["c1", "c2"]);
    expect(completed.map((n) => n.data?.event?.response?.usage)).toEqual([
      { input_tokens: 90, output_tokens: 12, total_tokens: 102 },
      { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
    ]);
  });

  it("run items in order: the first transfer's request, its errorFunction result stamped executed, then the second response's message", () => {
    expect(runItems.map((n) => [n.name, n.item?.type, n.item?.rawItem?.callId ?? null])).toEqual([
      ["handoff_requested", "handoff_call_item", "c1"],
      ["tool_output", "tool_call_output_item", "c1"],
      ["message_output_created", "message_output_item", null],
    ]);
    const out = runItems[1]?.item;
    expect(out?.executionStatus).toBe("executed");
    expect(out?.output).toBe(FEEDBACK);
    expect(out?.rawItem).toMatchObject({ type: "function_call_result", name: "transfer_to_X", callId: "c1", output: { type: "text", text: FEEDBACK } });
  });

  it("the second transfer call gets no run item of any kind, and no handoff output or agent update streams", () => {
    expect(runItems.filter((n) => n.item?.rawItem?.callId === "c2")).toEqual([]);
    expect(runItems.filter((n) => n.name === "handoff_occurred")).toEqual([]);
    expect(natives.filter((n) => n.type === "agent_updated_stream_event")).toEqual([]);
  });

  it("the second model call follows the failed transfer's result", () => {
    const resultAt = natives.indexOf(runItems[1]!);
    const secondAt = natives.findIndex((n) => n.data?.type === "model" && n.data.event?.type === "response.created" && n.data.event.response?.id === "resp_after");
    expect(resultAt).toBeGreaterThan(0);
    expect(secondAt).toBeGreaterThan(resultAt);
  });
});

describe(`openai handoff engine fixture ${NAME}: the shipped facet over it`, () => {
  type Tagged = { i: number | "flush"; ev: AgEvent & Record<string, unknown> };
  function drive(): { tagged: Tagged[]; r: Reducer } {
    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    const r = new Reducer();
    const tagged: Tagged[] = [];
    natives.forEach((nat, i) => {
      for (const ev of n.push(nat as never)) {
        r.push(ev);
        tagged.push({ i, ev: ev as Tagged["ev"] });
      }
    });
    for (const ev of n.flush()) {
      r.push(ev);
      tagged.push({ i: "flush", ev: ev as Tagged["ev"] });
    }
    return { tagged, r };
  }
  const at = (i: number | "flush", tagged: Tagged[]) => tagged.filter((t) => t.i === i).map((t) => [t.ev.type, t.ev["turnId"] ?? null, t.ev["toolCallId"] ?? null]);

  it("both calls open in the source round; the failed transfer's result closes the nested turn with turn.error, then subagent.done, then the call's tool.done ok, and releases the source round in the same push", () => {
    const { tagged } = drive();
    const requested = natives.indexOf(runItems[0]!);
    const result = natives.indexOf(runItems[1]!);
    expect(tagged.filter((t) => t.ev.type === "tool.start").map((t) => [t.ev["turnId"], t.ev["toolCallId"]])).toEqual([
      ["turn_resp_src", "c1"],
      ["turn_resp_src", "c2"],
    ]);
    expect(at(requested, tagged)).toEqual([["subagent.start", "turn_inv1_handoff_1", null]]);
    expect(at(result, tagged)).toEqual([
      ["turn.error", "turn_inv1_handoff_1", null],
      ["subagent.done", "turn_inv1_handoff_1", null],
      ["tool.done", "turn_resp_src", "c1"],
      ["ext.openai.dropped-call", null, "c2"],
      ["message.end", null, null],
      ["turn.done", "turn_resp_src", null],
    ]);
    const done = tagged.find((t) => t.ev.type === "tool.done")!.ev;
    expect(done).toMatchObject({ outcome: "ok", content: [{ type: "text", text: FEEDBACK }], providerMetadata: { executionStatus: "executed" } });
    expect(tagged.find((t) => t.ev.type === "turn.error")!.ev).toMatchObject({ message: "Handoff invocation failed" });
  });

  it("c2 never gets a tool.done; the source round closes success before the second response's turn.start; flush emits nothing", () => {
    const { tagged } = drive();
    expect(tagged.filter((t) => t.ev.type === "tool.done" && t.ev["toolCallId"] === "c2")).toEqual([]);
    const terminals = tagged.filter((t) => t.ev.type === "turn.done" || t.ev.type === "turn.abort" || t.ev.type === "turn.error");
    expect(terminals.map((t) => [t.i === "flush" ? "flush" : "push", t.ev.type, t.ev["turnId"], (t.ev["outcome"] as { type?: string } | undefined)?.type ?? null])).toEqual([
      ["push", "turn.error", "turn_inv1_handoff_1", null],
      ["push", "turn.done", "turn_resp_src", "success"],
      ["push", "turn.done", "turn_resp_after", "success"],
    ]);
    const srcDone = tagged.findIndex((t) => t.ev.type === "turn.done" && t.ev["turnId"] === "turn_resp_src");
    const afterStart = tagged.findIndex((t) => t.ev.type === "turn.start" && t.ev["turnId"] === "turn_resp_after");
    expect(srcDone).toBeGreaterThanOrEqual(0);
    expect(srcDone).toBeLessThan(afterStart);
    expect(at("flush", tagged)).toEqual([]);
  });

  it("each response's usage rides exactly one event, its round's turn.done; the source round's message.end carries none", () => {
    const { tagged } = drive();
    const carrying = (input: number) => tagged.filter((t) => (t.ev["usage"] as { inputTokens?: number } | undefined)?.inputTokens === input);
    expect(carrying(90).map((t) => [t.i === "flush" ? "flush" : "push", t.ev.type, t.ev["turnId"]])).toEqual([["push", "turn.done", "turn_resp_src"]]);
    expect(carrying(90)[0]?.ev["usage"]).toEqual({ cumulative: false, inputTokens: 90, outputTokens: 12, totalTokens: 102 });
    expect(carrying(7).map((t) => [t.ev.type, t.ev["turnId"]])).toEqual([["turn.done", "turn_resp_after"]]);
    const srcEnd = tagged.filter((t) => t.ev.type === "message.end" && t.i === natives.indexOf(runItems[1]!));
    expect(srcEnd).toHaveLength(1);
    expect(srcEnd[0]!.ev["usage"]).toBeUndefined();
  });

  it("the fold: the source round success with its usage and c2 as a tool-call with no tool-result, the nested turn error, the second round success with its usage; no resync", () => {
    const { r } = drive();
    expect(r.needsResync).toBe(false);
    const turns = r.result().turns.map((t) => ({ turnId: t.turnId, outcome: t.outcome ?? null, usage: t.usage ?? null }));
    expect(turns).toEqual([
      { turnId: "turn_resp_src", outcome: { type: "success" }, usage: { cumulative: false, inputTokens: 90, outputTokens: 12, totalTokens: 102 } },
      { turnId: "turn_inv1_handoff_1", outcome: { type: "error", message: "Handoff invocation failed" }, usage: null },
      { turnId: "turn_resp_after", outcome: { type: "success" }, usage: { cumulative: false, inputTokens: 7, outputTokens: 3, totalTokens: 10 } },
    ]);
    const blocks = r
      .result()
      .messages.flatMap((m) => m.content as Array<{ type: string; toolCallId?: string }>)
      .filter((b) => b.toolCallId === "c2")
      .map((b) => b.type);
    expect(blocks).toEqual(["tool-call"]);
  });
});
