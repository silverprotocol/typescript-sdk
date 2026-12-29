/**
 * Work that goes on after the answer: ADK does not tell it, so the app reports it, as the README says ("What your app has to
 * add"). Here an app does so after a run whose tool only answered that it had begun.
 */
import { AgEvent, inputStanding, type JsonValue, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const ev = (role: string, part: Obj, more: Obj = {}): Obj => ({ invocationId: "i", author: "a", content: { role, parts: [part] }, ...more });
const run: Obj[] = [
  ev("model", { functionCall: { id: "c1", name: "export", args: {} } }, { longRunningToolIds: ["c1"] }),
  ev("user", { functionResponse: { id: "c1", name: "export", response: { status: "pending" } } }),
  ev("model", { text: "I have started it." }, { turnComplete: true, finishReason: "STOP" }),
];

/** What a client knows of the user's message after the run and the reports of the app. */
function after(reports: Obj[]): { standing: string; reader: Reducer } {
  const n = createAdkNormalizer({ hostCompletion: true });
  const events = [...run, { type: "__host_complete__" }].flatMap((native) => n.push(native)).concat(n.flush());
  const [start] = events;
  const [turnId, threadId] = [Reflect.get(start ?? {}, "turnId"), Reflect.get(start ?? {}, "threadId")];
  const reader = new Reducer();
  for (const event of events) reader.push(event);
  reports.forEach((report, i) => {
    const own = report["type"] === "input.update" ? { type: "input.update", threadId, inputs: [{ inputId: "m1", turnIds: [turnId], ...(report["entry"] as Obj) }] } : { threadId, ...report };
    reader.push(AgEvent.parse({ ...own, seq: events.length + i }));
  });
  expect(reader.needsResync).toBe(false);
  return { standing: inputStanding(reader.result(), "m1").standing, reader };
}
const open: Obj = { type: "input.update", entry: { reportNumber: 1, asks: [] } };

describe("work that goes on after the answer", () => {
  it("nobody can say that it runs: with and without a report that leaves the list out, the client can't know", () => {
    expect(after([]).standing).toBe("unknown");
    expect(after([open]).standing).toBe("unknown");
  });

  it("its result arrives: with both lists empty the client knows that it has ended, and how", () => {
    const late = { type: "tool.late.result", toolCallId: "c1", status: "completed" };
    const done = after([open, late, { type: "input.update", entry: { reportNumber: 2, running: [], asks: [] } }]);
    expect(done.standing).toBe("ended");
    expect(done.reader.result().lateResults).toMatchObject([{ toolCallId: "c1", status: "completed" }]);
    // A list that is missing says that the app doesn't know, and a report without a number is none.
    expect(after([late, { type: "input.update", entry: { reportNumber: 2, running: [] } }]).standing).toBe("unknown");
    expect(() => after([{ type: "input.update", entry: { running: [], asks: [] } }])).toThrow();
  });
});
