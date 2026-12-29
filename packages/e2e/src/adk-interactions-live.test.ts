/**
 * ADK's Interactions route (`useInteractionsApi`), recorded live (fixtures/adk-interactions-live). The model asks for one call
 * of a counting tool. With streaming, ADK runs the tool three times for it; without, once. `events` are ADK's own events,
 * which the package reads; `raw` are Google's answers, only for proof.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AgEvent, Reducer, toWire } from "@silverprotocol/core";
import { createAdkNormalizer } from "@silverprotocol/google-adk";

type Part = { functionResponse?: { id: string; response: { counter: number } } };
interface Recording {
  raw: { event?: { step?: { type: string } }; answer?: { steps: { type: string }[] } }[];
  events: { content?: { parts?: Part[] } }[];
}
const load = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/adk-interactions-live/${name}.json`, import.meta.url), "utf8")) as Recording;

describe.each(["1.4.0", "2.7.0"])("ADK %s with useInteractionsApi", (version) => {
  it.each([["sse", 3], ["none", 1]] as const)("%s: the model asks once, and the tool runs %i times", (mode, runs) => {
    const { raw, events } = load(`adk-${version}-${mode}`);
    const asked = raw.flatMap(({ event, answer }) => [...(event?.step !== undefined ? [event.step] : []), ...(answer?.steps ?? [])]).filter(({ type }) => type === "function_call");
    expect(asked).toHaveLength(1);
    expect(events.flatMap((e) => e.content?.parts ?? []).flatMap((p) => (p.functionResponse !== undefined ? [p.functionResponse.response.counter] : []))).toEqual(Array.from({ length: runs }, (_, i) => i + 1));
  });

  it.each(["sse", "none"])("%s: the client has one card with a result, the answer, and needs no reload", (mode) => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    const r = new Reducer();
    for (const e of [...load(`adk-${version}-${mode}`).events.flatMap((native) => n.push(native as never)), ...n.flush()]) {
      expect(AgEvent.safeParse(toWire(e)).success).toBe(true);
      r.push(e);
    }
    expect(r.needsResync).toBe(false);
    const blocks = r.result().messages.flatMap((m) => m.content);
    expect(blocks.filter((b) => b.type === "tool-call")).toHaveLength(1);
    expect(blocks.filter((b) => b.type === "tool-result")).toMatchObject([{ toolCallId: "call_1", outcome: "ok" }]);
    expect(blocks.filter((b) => b.type === "text").map((b) => b.text).join("")).toBe("Done.");
    expect(r.result().turns.at(-1)?.outcome).toMatchObject({ type: "success" });
  });
});
