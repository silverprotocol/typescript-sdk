/**
 * Engine fixture for an OpenAI Agents SDK response that requests two
 * transfers, the first of which fails. The recorded corpus has no failing
 * handoff, so this run is generated here: the REAL @openai/agents `run()` (the
 * version packages/e2e pins) streamed over a structural fake Model, with no
 * key, no network and tracing off.
 *
 * Provenance: the run items, their order and their shapes are agents-core's
 * own. The raw Responses events are the fake model's, modelled on the recorded
 * function_call order. They are synthetic natives, not captures.
 *
 *  - two-transfers-first-fails: one response asks for two transfers. The
 *    first handoff's `onHandoff` throws and its `errorFunction` builds the
 *    transfer's result; agents-core keeps only the first handoff of a step, so
 *    the second call gets no run item. A second response then answers with
 *    text. Each response reports its own usage.
 *
 * Regenerate (never part of the gate):
 *   GEN_OPENAI_HANDOFF=1 npx vitest run --config ../../vitest.config.ts src/openai-handoff-fixtures.gen.test.ts
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Agent, handoff, run, setTracingDisabled } from "@openai/agents";
import type { JsonValue } from "@silverprotocol/core";

const OUT_DIR = join(import.meta.dirname, "..", "fixtures", "openai-handoff");
type Obj = { [k: string]: unknown };

/** A structural streamed Model: raw Responses events for `wire`, then
 *  response_done with the protocol items agents-openai's converter builds,
 *  reporting `usage` as [input, output] tokens. */
function fakeModel(rid: string, wire: Obj[], protocolItems: Obj[], usage: [number, number], text?: string) {
  return {
    async getResponse(): Promise<never> {
      throw new Error("stream only");
    },
    async *getStreamedResponse() {
      let seq = 0;
      yield { type: "response_started" };
      yield { type: "model", event: { type: "response.created", response: { id: rid, model: "fake" }, sequence_number: seq++ } };
      for (const [i, item] of wire.entries()) {
        yield { type: "model", event: { type: "response.output_item.added", item: { ...item, ...(item.type === "message" ? { content: [] } : {}) }, output_index: i, sequence_number: seq++ } };
        if (item.type === "message" && text !== undefined) {
          yield { type: "output_text_delta", delta: text };
          yield { type: "model", event: { type: "response.output_text.delta", item_id: item.id, delta: text, output_index: i, content_index: 0, sequence_number: seq++ } };
        }
        yield { type: "model", event: { type: "response.output_item.done", item, output_index: i, sequence_number: seq++ } };
      }
      yield { type: "model", event: { type: "response.completed", response: { id: rid, status: "completed", output: wire, usage: { input_tokens: usage[0], output_tokens: usage[1], total_tokens: usage[0] + usage[1] } }, sequence_number: seq++ } };
      yield { type: "response_done", response: { id: rid, usage: { requests: 1, inputTokens: usage[0], outputTokens: usage[1], totalTokens: usage[0] + usage[1] }, output: protocolItems } };
    },
  };
}

/** A structural streamed Model that serves one scripted response per call. */
function scriptedModel(calls: ReturnType<typeof fakeModel>[]) {
  let i = 0;
  return {
    async getResponse(): Promise<never> {
      throw new Error("stream only");
    },
    getStreamedResponse() {
      const m = calls[Math.min(i, calls.length - 1)]!;
      i += 1;
      return m.getStreamedResponse();
    },
  };
}

/** Drains one streamed run into JSON-safe natives. */
async function drain(stream: AsyncIterable<unknown> & { completed: Promise<void> }): Promise<JsonValue[]> {
  const out: JsonValue[] = [];
  for await (const ev of stream) out.push(JSON.parse(JSON.stringify(ev)) as JsonValue);
  await stream.completed;
  return out;
}

const write = (name: string, events: JsonValue[]) => writeFileSync(join(OUT_DIR, `${name}.native.json`), JSON.stringify(events, null, 2) + "\n");

const wireFc = (callId: string, name: string): Obj => ({ type: "function_call", id: `fc_${callId}`, call_id: callId, name, arguments: "{}", status: "completed" });
const protoFc = (callId: string, name: string): Obj => ({ type: "function_call", id: `fc_${callId}`, callId, name, arguments: "{}", status: "completed" });

describe.runIf(process.env["GEN_OPENAI_HANDOFF"] === "1")("openai handoff engine fixtures (real @openai/agents, fake model)", () => {
  it("writes two-transfers-first-fails", async () => {
    setTracingDisabled(true);
    const msg = { type: "message", id: "msg_2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] };
    const pmsg = { type: "message", id: "msg_2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done" }] };
    // One model serves every agent: the run never reaches X or Y.
    const model = () =>
      scriptedModel([
        fakeModel("resp_src", [wireFc("c1", "transfer_to_X"), wireFc("c2", "transfer_to_Y")], [protoFc("c1", "transfer_to_X"), protoFc("c2", "transfer_to_Y")], [90, 12]),
        fakeModel("resp_after", [msg], [pmsg], [7, 3], "done"),
      ]) as never;
    const shared = model();
    const X = new Agent({ name: "X", instructions: "x", model: shared });
    const Y = new Agent({ name: "Y", instructions: "y", model: shared });
    const failing = handoff(X, {
      onHandoff: () => {
        throw new Error("boom");
      },
      errorFunction: () => "handoff failed: boom",
    } as never);
    const triage = new Agent({ name: "Triage", instructions: "t", model: shared, handoffs: [failing, handoff(Y)] });
    const natives = await drain((await run(triage, "hi", { stream: true })) as never);
    expect(natives.length).toBeGreaterThan(0);
    write("two-transfers-first-fails", natives);
  }, 120_000);
});
