/** ADK live sessions in which a tool asks a person (fixtures/adk-live-pause): what ADK's stream says, and what a client gets. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type AgEvent, Reducer } from "@silverprotocol/core";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const Names = z.record(z.string(), z.unknown());
const Stream = z.array(
  z.looseObject({
    content: z.looseObject({ parts: z.array(z.looseObject({ text: z.string().optional(), functionResponse: z.looseObject({ id: z.string() }).optional() })) }).optional(),
    actions: z.looseObject({ requestedToolConfirmations: Names, requestedAuthConfigs: Names }),
    turnComplete: z.boolean().optional(),
  }),
);
const load = (name: string): unknown => JSON.parse(readFileSync(join(import.meta.dirname, "..", "fixtures", "adk-live-pause", `${name}.native.json`), "utf8"));

/** Each recording, the calls that wait in it, those of them that the turn pauses for, and how the turn closes. */
const CASES: [string, string[], string[], string][] = [
  ["approval", ["call-pay"], [], '"success"'],
  ["asks-itself", ["call-book"], [], '"success"'],
  ["sign-in", ["call-read_mail"], ["call-read_mail"], '"paused"'],
  ["approval-beside-sign-in", ["call-pay", "call-read_mail"], ["call-read_mail"], '"paused"'],
  ["approval-then-interrupted", ["call-pay"], [], '"turn.abort"'],
  ["approval-then-error", ["call-pay"], [], '"turn.error"'],
];

describe.each(CASES)("ADK live session: %s", (name, waiting, pausedFor, close) => {
  it("ADK names each call that waits on the event that answers it, and does not wait", () => {
    const events = Stream.parse(load(name));
    const at = events.findIndex((e) => e.content?.parts.some((p) => p.functionResponse !== undefined));
    const { requestedToolConfirmations, requestedAuthConfigs } = events[at]!.actions;
    expect([...Object.keys(requestedToolConfirmations), ...Object.keys(requestedAuthConfigs)].sort()).toEqual([...waiting].sort());
    expect(events[at]!.content!.parts.map((p) => p.functionResponse?.id).sort()).toEqual([...waiting].sort());
    expect(events.slice(at + 1).some((e) => e.content?.parts.some((p) => p.text !== undefined))).toBe(!name.includes("then"));
    expect(events.at(-1)!.turnComplete).toBe(true);
  });

  it.each([true, false])("a call that the turn does not pause for has one result, before the turn closes (host completion: %s)", (hostCompletion) => {
    const n = createAdkNormalizer({ hostCompletion });
    const out: AgEvent[] = z.array(z.json()).parse(load(name)).flatMap((e) => n.push(e));
    if (hostCompletion) out.push(...n.push({ type: "__host_complete__" }));
    const pushed = out.length;
    out.push(...n.flush());
    const reader = new Reducer();
    for (const e of out) reader.push(e);
    expect(reader.needsResync).toBe(false);
    const closes = out.flatMap((e, i) => (e.type === "turn.done" || e.type === "turn.abort" || e.type === "turn.error" ? [{ i, close: e }] : []));
    expect(closes).toHaveLength(1);
    expect(JSON.stringify(closes[0]!.close)).toContain(close);
    for (const id of waiting.filter((w) => !pausedFor.includes(w))) {
      const results = out.flatMap((e, i) => (e.type === "tool.done" && e.toolCallId === id ? [i] : []));
      // Without the host's completion an error closes the turn from flush(), which gives out no result.
      if (close === '"turn.error"' && closes[0]!.i >= pushed) expect(results.length, id).toBeLessThanOrEqual(1);
      else expect(results, id).toHaveLength(1);
      for (const at of results) expect(at).toBeLessThan(closes[0]!.i);
      expect(JSON.stringify(closes[0]!.close)).not.toContain(id);
    }
  });
});
