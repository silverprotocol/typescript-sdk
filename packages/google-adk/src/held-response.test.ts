/**
 * A call that waits for a yes or for a sign-in has no result yet, though ADK gives it a first response. The package holds
 * that one: while the turn pauses for the call, nothing goes out; where it does not, the response goes out as the call's one
 * result before the turn closes; and never at the end of a stream that was cut.
 */
import { type AgEvent, AgPausedAsk, type JsonValue, Reducer, TOOL_FAILED } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";
import { isJsonObject } from "./json-guards.js";

type Obj = { [k: string]: JsonValue };
const PENDING = "This tool call requires confirmation, please approve or reject.";
const ev = (parts: Obj[], extra: Obj = {}): Obj => ({ invocationId: "i", author: "a", content: { role: "model", parts }, ...extra });
const call = (...ids: string[]): Obj => ev(ids.map((id) => ({ functionCall: { id, name: "pay", args: {} } })));
const answer = (id: string, response: Obj, extra: Obj = {}): Obj => ({ ...ev([]), content: { role: "user", parts: [{ functionResponse: { id, name: "pay", response } }] }, ...extra });
const approvalFor = (...ids: string[]): Obj => ({ actions: { requestedToolConfirmations: Object.fromEntries(ids.map((id) => [id, { hint: "Pay?", confirmed: false }])) } });
const signInFor = (id: string): Obj => ({ actions: { requestedAuthConfigs: { [id]: { authScheme: { type: "apiKey", in: "header", name: "X" }, credentialKey: "k" } } } });
/** ADK's own question for a sign-in, which stands before the response of the call that waits. */
const signInCall = (id: string): Obj => ev([{ functionCall: { id: `ask-${id}`, name: "adk_request_credential", args: { functionCallId: id, authConfig: { authScheme: { type: "apiKey", in: "header", name: "X" }, credentialKey: "k" } } } }], { longRunningToolIds: [`ask-${id}`] });
/** ADK's own question for a yes, which stands after the response of the call that waits, and ends the pause. */
const approvalCall = (id: string): Obj => ev([{ functionCall: { id: `ask-${id}`, name: "adk_request_confirmation", args: { originalFunctionCall: { id, name: "pay", args: {} }, toolConfirmation: { hint: "Pay?", confirmed: false } } } }], { longRunningToolIds: [`ask-${id}`], ...approvalFor(id) });
const text = ev([{ text: "I could not." }], { turnComplete: true, finishReason: "STOP" });
const COMPLETE: Obj = { type: "__host_complete__" };

const ended = (outcome: unknown): string => {
  if (!isJsonObject(outcome)) return "?";
  return outcome["type"] === "paused" ? `paused for ${AgPausedAsk.array().parse(outcome["asks"]).length}` : String(outcome["type"]);
};
/** What goes out, in short, from push() and from flush(); the fold must read all of it. */
function drive(natives: Obj[]): { pushed: string[]; flushed: string[]; results: number } {
  const n = createAdkNormalizer({ hostCompletion: natives.includes(COMPLETE) });
  const short = (events: AgEvent[]): string[] =>
    events.flatMap((e) =>
      e.type === "tool.done" ? [`${e.toolCallId} ${typeof e.outcome === "string" ? e.outcome : "?"}`] : e.type === "text.delta" ? ["text"] : e.type === "turn.done" ? [ended(e.outcome)] : e.type === "turn.error" || e.type === "turn.abort" ? [e.type] : [],
    );
  const pushed = natives.flatMap((e) => n.push(structuredClone(e)));
  const flushed = n.flush();
  const reader = new Reducer();
  for (const e of [...pushed, ...flushed]) reader.push(e);
  expect(reader.needsResync).toBe(false);
  return { pushed: short(pushed), flushed: short(flushed), results: reader.result().messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result").length };
}

const live = [call("c1"), answer("c1", { error: PENDING }, approvalFor("c1"))]; // the event that names the call answers it: nobody is asked

describe("the first response of a call that waits", () => {
  it("the turn pauses for the call: it has no result, whatever the tool returned beside its request", () => {
    for (const response of [{}, { error: PENDING }, { result: "Please sign in." }, { content: [{ type: "text", text: "Please sign in." }] }, { isError: true, content: [] }] as Obj[]) {
      const natives = [call("c1"), signInCall("c1"), answer("c1", response, signInFor("c1"))];
      expect(drive([...natives, COMPLETE])).toEqual({ pushed: ["paused for 1"], flushed: [], results: 0 });
      expect(drive([...natives, text])).toEqual({ pushed: ["text"], flushed: ["paused for 1"], results: 0 });
    }
  });

  it("the turn ends well: the response is the call's one result, before the words that the model wrote after it", () => {
    expect(drive([...live, text])).toEqual({ pushed: ["c1 error", "text", "success"], flushed: [], results: 1 });
    expect(drive([...live, text, COMPLETE])).toEqual({ pushed: ["c1 error", "text", "success"], flushed: [], results: 1 });
    expect(drive([...live, COMPLETE])).toEqual({ pushed: ["c1 error", "success"], flushed: [], results: 1 });
  });

  it.each<[string, Obj[], string]>([
    ["the app reports an error", [{ type: "__host_error__", code: "E", message: "x" }], "turn.error"],
    ["ADK reports an error", [{ ...ev([]), content: null, errorCode: "UNKNOWN_ERROR", errorMessage: "x" }, COMPLETE], "turn.error"],
    ["the app cancels", [{ type: "__host_cancelled__" }], "turn.abort"],
    ["the person speaks in between", [{ invocationId: "i", author: "a", interrupted: true }, { invocationId: "i", author: "a", turnComplete: true }], "turn.abort"],
  ])("%s: the response goes out before the turn closes, also for a call that a person was asked about", (_name, end, terminal) => {
    expect(drive([...live, ...end])).toEqual({ pushed: ["c1 error", terminal], flushed: [], results: 1 });
    if (terminal === "turn.abort") expect(drive([call("c1"), signInCall("c1"), answer("c1", {}, signInFor("c1")), ...end])).toEqual({ pushed: ["c1 ok", terminal], flushed: [], results: 1 });
  });

  it("the turn pauses for another call: this one has its result before that", () => {
    const natives = [call("c1", "c2"), signInCall("c2"), answer("c1", { error: PENDING }, approvalFor("c1")), answer("c2", {}, signInFor("c2"))];
    expect(drive([...natives, COMPLETE])).toEqual({ pushed: ["c1 error", "paused for 1"], flushed: [], results: 1 });
    expect(drive([...natives, text])).toEqual({ pushed: ["c1 error", "text"], flushed: ["paused for 1"], results: 1 });
  });

  it("the stream is cut: nothing goes out for the call", () => {
    expect(drive(live)).toEqual({ pushed: [], flushed: ["turn.abort"], results: 0 });
  });

  describe("without the host's completion, the turn closes only when the stream ends", () => {
    const failed = (author = "a"): Obj => ({ invocationId: "i", author, errorCode: "UNKNOWN_ERROR", errorMessage: "x" });
    const interrupted: Obj = { invocationId: "i", author: "a", interrupted: true };
    const open = [call("c1"), signInCall("c1"), answer("c1", {}, signInFor("c1"))];

    it("the agent of the call meets an error or is interrupted: the response goes out at that event", () => {
      expect(drive([...live, failed()])).toEqual({ pushed: ["c1 error"], flushed: ["turn.error"], results: 1 });
      expect(drive([...live, interrupted])).toEqual({ pushed: ["c1 error"], flushed: ["turn.abort"], results: 1 });
    });

    it("a person is asked about the call: it stays open, and the error has a turn of its own", () => {
      expect(drive([...open, failed()])).toEqual({ pushed: [], flushed: ["paused for 1", "turn.error"], results: 0 });
    });

    it("an error of another agent lets nothing out, since the question about the call may still come", () => {
      expect(drive([...live, failed("b"), approvalCall("c1"), COMPLETE])).toEqual({ pushed: ["paused for 1", "turn.error"], flushed: [], results: 0 });
    });

    // What the package can't know. An app that sends the completion has the result in the first and the last.
    it("limit: only another agent met an error", () => {
      expect(drive([...live, failed("b")])).toEqual({ pushed: [], flushed: ["turn.error"], results: 0 });
      expect(drive([...live, failed("b"), COMPLETE])).toEqual({ pushed: ["c1 error", "turn.error"], flushed: [], results: 1 });
    });

    it("limit: a sign-in is open, and the session is interrupted and then cut", () => {
      expect(drive([...open, interrupted])).toEqual({ pushed: [], flushed: ["turn.abort"], results: 0 });
    });

    it("limit: another node of a Workflow ends the run, which looks like a cut", () => {
      const last = { ...text, author: "b", nodeInfo: { path: "flow.last" } };
      expect(drive([...live, last])).toEqual({ pushed: ["text"], flushed: ["turn.abort"], results: 0 });
      expect(drive([...live, last, COMPLETE])).toEqual({ pushed: ["text", "c1 error", "success"], flushed: [], results: 1 });
    });
  });

  it("a later response for the call takes the place of the first", () => {
    expect(drive([...live, answer("c1", { error: "No such account." }), text])).toEqual({ pushed: ["c1 error", "text", "success"], flushed: [], results: 1 });
  });

  it("ADK's sentence that the call waits is a failure with that sentence as its reason; what the tool itself returned reads as any response does", () => {
    const done = (response: Obj) => [call("c1"), answer("c1", response, approvalFor("c1")), text].reduce<{ n: ReturnType<typeof createAdkNormalizer>; out: AgEvent[] }>(({ n, out }, e) => ({ n, out: [...out, ...n.push(e)] }), { n: createAdkNormalizer(), out: [] }).out.find((e) => e.type === "tool.done");
    expect(done({ error: PENDING })).toMatchObject({ outcome: "error", isError: true, errorText: PENDING, content: [{ type: "data", name: "pay", data: { error: PENDING } }] });
    expect(done({ isError: true, content: [{ type: "text", text: "No." }] })).toMatchObject({ outcome: "error", isError: true });
    expect(done({ error: PENDING, error_code: "E1" })).toMatchObject({ outcome: "error", errorText: PENDING, errorCode: "E1" });
    const signIn = "Pending User Authorization.";
    expect(done({ result: signIn })).toMatchObject({ outcome: "error", isError: true, errorText: signIn, content: [{ type: "text", text: signIn }] });
    expect(done({ result: "Please sign in." })).toMatchObject({ outcome: "ok" }); // the app's own text for it
    expect(done({ result: signIn, files: ["x"] })).toMatchObject({ outcome: "ok" });
    expect(done({ files: ["x"] })).toMatchObject({ outcome: "ok", content: [{ type: "data", name: "pay", data: { files: ["x"] } }] });
    expect(done({ error: "No such account." })).toMatchObject({ outcome: "error", isError: true, errorText: TOOL_FAILED });
  });

  it("only ADK's sentence says that the call waits, and its question comes later: no result while it is open; with no question, the response goes out", () => {
    const question = ev([{ functionCall: { id: "ask", name: "adk_request_confirmation", args: { originalFunctionCall: { id: "c1", name: "pay", args: {} }, toolConfirmation: { hint: "Pay?", confirmed: false } } } }], { longRunningToolIds: ["ask"], ...approvalFor("c1") });
    const both: Obj[] = [call("c1", "c2"), { ...ev([]), content: { role: "user", parts: [{ functionResponse: { id: "c1", name: "pay", response: { error: PENDING } } }, { functionResponse: { id: "c2", name: "pay", response: { done: true } } }] satisfies Obj[] } }];
    expect(drive([...both, question, COMPLETE])).toEqual({ pushed: ["c2 ok", "paused for 1"], flushed: [], results: 1 });
    expect(drive([...both, text])).toEqual({ pushed: ["c2 ok", "c1 error", "text", "success"], flushed: [], results: 2 });
  });

  it("a tool that waited for a sign-in and never ran shows as failed where the app stops the run; the same words of a tool that waited for nothing are its result", () => {
    const own: Obj = { result: "Pending User Authorization." };
    expect(drive([call("c1"), signInCall("c1"), answer("c1", own, signInFor("c1")), { type: "__host_cancelled__" }])).toEqual({ pushed: ["c1 error", "turn.abort"], flushed: [], results: 1 });
    expect(drive([call("c1"), answer("c1", own), text])).toEqual({ pushed: ["c1 ok", "text", "success"], flushed: [], results: 1 });
  });

  it("a response without an id goes out as it comes, and not as a failure: nothing pairs it with the question", () => {
    const bare = (part: Obj, role: string): Obj => ({ ...ev([]), content: { role, parts: [part] } });
    const natives = [bare({ functionCall: { name: "pay", args: {} } }, "model"), bare({ functionResponse: { name: "pay", response: { error: PENDING } } }, "user"), approvalCall("c1"), COMPLETE];
    const { pushed } = drive(natives);
    expect(pushed).toEqual([expect.stringMatching(/ ok$/), "paused for 1"]);
  });

  // Agents side by side, calls that are asked about, answered in passing or never, words in between, and every way to end.
  // The seeds are fixed, so a failure names a run that can be repeated.
  it.each(Array.from({ length: 300 }, (_, seed) => seed))("a random run, seed %i: a call has one result under a turn that closed, unless its close asks about the call", (seed) => {
    let state = seed * 2654435761 + 1;
    const below = (n: number): number => {
      state = (Math.imul(state ^ (state >>> 15), 2246822519) + 0x9e3779b9) >>> 0;
      return (state >>> 8) % n;
    };
    const natives: Obj[] = [];
    const lines = Array.from({ length: 1 + below(3) }, (_, agent) => {
      const by = (e: Obj): Obj => ({ ...e, author: `agent${agent}`, ...(agent > 0 ? { branch: `root.agent${agent}` } : {}) });
      return Array.from({ length: 1 + below(3) }, (__, n) => {
        const id = `c${agent}${n}`;
        const waits = [{}, { error: PENDING }, { note: "Please wait." }, { isError: true, content: [] }][below(4)] as Obj;
        const way = below(8);
        if (way === 0) return [call(id), signInCall(id), answer(id, waits, signInFor(id))];
        if (way === 1) return [call(id), answer(id, waits, approvalFor(id))];
        if (way === 2) return [call(id), answer(id, waits, approvalFor(id)), answer(id, { done: true })];
        if (way === 3) return [call(id), answer(id, { done: true })];
        if (way === 4) return [call(id), answer(id, waits, approvalFor(id)), ev([{ text: "I go on." }])];
        if (way === 5) return [call(id), answer(id, waits, approvalFor(id)), approvalCall(id)]; // the question comes after the response
        if (way === 6) return [call(id), answer(id, waits, approvalFor(id)), { ...ev([]), content: null, errorCode: "UNKNOWN_ERROR", errorMessage: "x" }];
        return [{ ...ev([]), content: null, errorCode: "UNKNOWN_ERROR", errorMessage: "x" }];
      }).flat().map(by);
    });
    while (lines.some((l) => l.length > 0)) natives.push(...(lines[below(lines.length)]?.splice(0, 1) ?? []));
    const end = below(6);
    const ends: Obj[][] = [[COMPLETE], [text, COMPLETE], [{ type: "__host_error__", code: "E", message: "x" }], [{ type: "__host_cancelled__" }], [{ invocationId: "i", author: "agent0", interrupted: true }, { invocationId: "i", author: "agent0", turnComplete: true }], []];
    const all = [...natives, ...(ends[end] ?? [])];

    const n = createAdkNormalizer({ hostCompletion: true });
    const pushed = all.flatMap((e) => n.push(structuredClone(e)));
    const flushed = n.flush();
    const reader = new Reducer();
    for (const e of [...pushed, ...flushed]) reader.push(e);
    expect(reader.needsResync).toBe(false);
    expect(flushed.filter((e) => e.type === "tool.done")).toEqual([]);
    const closed = pushed.some((e) => e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort");
    expect(closed).toBe(end < 5);
    const listed = JSON.stringify(pushed.filter((e) => e.type === "turn.done"));
    for (const e of all) {
      for (const part of isJsonObject(e["content"]) && Array.isArray(e["content"]["parts"]) ? e["content"]["parts"] : []) {
        const fc = isJsonObject(part) && isJsonObject(part["functionCall"]) ? part["functionCall"] : undefined;
        if (fc === undefined || fc["name"] !== "pay") continue;
        const results = pushed.filter((x) => x.type === "tool.done" && x.toolCallId === fc["id"]).length;
        const asked = listed.includes(`"toolCallId":"${String(fc["id"])}"`);
        if (closed) expect([fc["id"], results]).toEqual([fc["id"], asked ? 0 : 1]);
        else expect(results).toBeLessThanOrEqual(1);
      }
    }
  });
});
