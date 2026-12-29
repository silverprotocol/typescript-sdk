/** What the input converter reports, pushed before the run: it is part of the run's one turn. */
import { describe, expect, it } from "vitest";
import type { AgEvent, JsonValue } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const result = (id: string, extra: Obj = {}): Obj => ({ author: "user", content: { role: "user", parts: [{ functionResponse: { id, name: "pick", response: { result: "A file." } } }] }, ...extra });
const answer = (invocationId: string): Obj => ({ invocationId, author: "agent", finishReason: "STOP", content: { role: "model", parts: [{ text: "Done." }] } });
const types = (events: AgEvent[]): string[] => events.map((e) => e.type).filter((t) => t.startsWith("turn.") || t === "tool.done" || t === "text.delta");
const made = () => createAdkNormalizer({ invokeId: "run", hostCompletion: true });

describe("createAdkNormalizer — results that the input converter reports", () => {
  it("wait for the run's first event, and come before it in its turn", () => {
    const n = made();
    expect([...n.push(result("a")), ...n.push(result("b"))]).toEqual([]);
    const events = [...n.push(answer("inv-2")), ...n.push({ type: "__host_complete__" }), ...n.flush()];
    expect(types(events)).toEqual(["turn.start", "tool.done", "tool.done", "text.delta", "turn.done"]);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i));
  });

  it("are not lost when the run gives no event, stops, or fails", () => {
    for (const end of [undefined, { type: "__host_complete__" }, { type: "__host_cancelled__" }, new Error("PLANTED")]) {
      const n = made();
      const events = [...n.push(result("a")), ...(end !== undefined ? n.push(end) : []), ...n.flush()];
      expect(types(events).slice(0, 2), String(end)).toEqual(["turn.start", "tool.done"]);
      expect(JSON.stringify(events)).not.toContain("PLANTED");
    }
  });

  it("wait as a copy: a member that throws when it is read goes no further, and what the app changes meanwhile changes nothing", () => {
    const whole = (first: unknown, meanwhile = (): void => {}): AgEvent[] => {
      const n = made();
      const out = n.push(first);
      meanwhile();
      return [...out, ...n.push(answer("inv-2")), ...n.push({ type: "__host_complete__" }), ...n.flush()];
    };
    const plain = whole(result("a"));
    const throwing = Object.defineProperty({ ...result("a") }, "extra", { enumerable: true, get: () => { throw new Error("PLANTED"); } });
    const events = whole(throwing);
    expect(types(events)).toEqual(types(plain));
    expect(JSON.stringify(events)).not.toContain("PLANTED");
    // One that can be read a few times only, whatever that number is.
    for (let reads = 0; reads < 12; reads++) {
      let left = reads;
      const tiring = Object.defineProperty({ ...result("a") }, "extra", { enumerable: true, get: () => { if (left-- <= 0) throw new Error("PLANTED"); return "x"; } });
      expect(JSON.stringify(whole(tiring)), String(reads)).not.toContain("PLANTED");
    }
    const live = result("a");
    expect(whole(live, () => void (live["content"] = { role: "user", parts: [] }))).toEqual(plain);
  });

  it("an event of ADK never waits: one that names its invocation, one after the first, and one with more than results", () => {
    expect(types(made().push(result("a", { invocationId: "inv-1" })))).toEqual(["turn.start", "tool.done"]);
    const n = made();
    n.push(answer("inv-1"));
    expect(n.push(result("a")).length).toBeGreaterThan(0);
    expect(made().push({ author: "agent", content: { role: "model", parts: [{ text: "Hi." }] } }).length).toBeGreaterThan(0);
    const hostile = { get content(): never { throw new Error("PLANTED"); } };
    expect(() => made().push(hostile)).not.toThrow();
  });
});
