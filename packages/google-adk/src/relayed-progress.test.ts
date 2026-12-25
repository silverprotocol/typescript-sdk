/**
 * A remote agent's progress, relayed by ADK's RemoteA2AAgent. From @google/adk
 * 2.7.0 the relay marks every part of a "submitted" or "working" status as
 * thought. Its text maps to a reasoning block, and the block's
 * providerMetadata.google.remoteTaskState says that it relays a remote task's
 * status, unless the remote agent itself sent the part as a thought.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, JsonValue, Reducer, toJsonValue } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };

function drive(natives: Obj[]): AgEvent[] {
  const n = createAdkNormalizer({ invokeId: "adk" });
  const out = [...natives.flatMap((e) => n.push(toJsonValue(e))), ...n.flush()];
  for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
  return out;
}

type Sent = { text: string; thought?: boolean };
const sentPart = (p: Sent): Obj => ({ kind: "text", text: p.text, ...(p.thought === true ? { metadata: { adk_thought: true } } : {}) });
const message = (parts: Sent[]): Obj => ({ kind: "message", messageId: "m-1", role: "agent", parts: parts.map(sentPart) });
/** The event ADK yields for a status: every part marked as thought, the status as sent under `a2a:response`. */
const relayed = (response: Obj, texts: string[], extra: Obj = {}): Obj => ({
  invocationId: "inv-1",
  author: "remote",
  partial: true,
  content: { role: "model", parts: texts.map((text) => ({ text, thought: true })) },
  customMetadata: { "a2a:response": response },
  ...extra,
});
const statusUpdate = (state: string, parts: Sent[]): Obj => ({ kind: "status-update", taskId: "task-1", contextId: "ctx-1", final: false, status: { state, message: message(parts) } });
/** Each reasoning block's text and vendor metadata, from the fold. */
function reasoning(out: AgEvent[]): Array<[string, unknown]> {
  const r = new Reducer();
  for (const e of out) r.push(e);
  expect(r.needsResync).toBe(false);
  return r.result().messages.flatMap((m) => m.content.flatMap((b): Array<[string, unknown]> => (b.type === "reasoning" ? [[b.text ?? "", b.providerMetadata]] : [])));
}
const mark = (state: string) => ({ google: { remoteTaskState: state } });

describe("createAdkNormalizer — a remote agent's progress text, marked as thought by ADK's relay", () => {
  it("marks the reasoning block with the remote task's state, for a status update and for a task", () => {
    for (const state of ["submitted", "working"]) {
      expect(reasoning(drive([relayed(statusUpdate(state, [{ text: "Looking." }]), ["Looking."])])), state).toEqual([["Looking.", mark(state)]]);
      const task: Obj = { kind: "task", id: "task-1", contextId: "ctx-1", status: { state, message: message([{ text: "Queued." }]) } };
      expect(reasoning(drive([relayed(task, ["Queued."])])), `task ${state}`).toEqual([["Queued.", mark(state)]]);
      expect(reasoning(drive([relayed(task, ["Queued."], { partial: false })])), `task ${state}, not partial`).toEqual([["Queued.", mark(state)]]);
    }
  });

  it("does not mark a part the remote agent sent as its own thought, beside one it did not", () => {
    const sent: Sent[] = [{ text: "I should check.", thought: true }, { text: "Looking." }, { text: "Hm.", thought: true }];
    expect(reasoning(drive([relayed(statusUpdate("working", sent), sent.map((p) => p.text))]))).toEqual([
      ["I should check.", undefined],
      ["Looking.", mark("working")],
      ["Hm.", undefined],
    ]);
  });

  it("matches a task's artifact parts first, then its status message's", () => {
    const task: Obj = {
      kind: "task",
      id: "task-1",
      contextId: "ctx-1",
      artifacts: [
        { artifactId: "a-1", parts: [sentPart({ text: "Draft." }), sentPart({ text: "Why.", thought: true })] },
        { artifactId: "a-2", parts: [sentPart({ text: "Second." })] },
      ],
      status: { state: "working", message: message([{ text: "Looking." }]) },
    };
    expect(reasoning(drive([relayed(task, ["Draft.", "Why.", "Second.", "Looking."])]))).toEqual([
      ["Draft.", mark("working")],
      ["Why.", undefined],
      ["Second.", mark("working")],
      ["Looking.", mark("working")],
    ]);
  });

  it("reads the remote agent's own thought by truthiness, as ADK does", () => {
    for (const [value, own] of [[true, true], [1, true], ["true", true], [false, false], [0, false], [null, false]] as Array<[JsonValue, boolean]>) {
      const status: Obj = { kind: "status-update", status: { state: "working", message: { kind: "message", parts: [{ kind: "text", text: "Hm.", metadata: { adk_thought: value } }] } } };
      expect(reasoning(drive([relayed(status, ["Hm."])])), JSON.stringify(value)).toEqual([["Hm.", own ? undefined : mark("working")]]);
    }
  });

  it("marks only a part whose text is the one sent at its place: with one part skipped and one added, the agent's own thought stays unmarked", () => {
    const status: Obj = {
      kind: "status-update",
      status: { state: "working", message: { kind: "message", parts: [{ kind: "data" }, { kind: "data", data: { link: 1 } }, sentPart({ text: "Own thought.", thought: true }), sentPart({ text: "Looking." })] } },
    };
    expect(reasoning(drive([relayed(status, ["{}", "Blocked link.", "Own thought.", "Looking."])]))).toEqual([["{}", undefined], ["Blocked link.", undefined], ["Own thought.", undefined], ["Looking.", mark("working")]]);
    expect(reasoning(drive([relayed(status, ["{}", "Own thought.", "Blocked link.", "Looking."])]))).toEqual([["{}", undefined], ["Own thought.", undefined], ["Blocked link.", undefined], ["Looking.", mark("working")]]);
  });

  it("matches by the part's place in the native event when an earlier part holds two payloads", () => {
    const status: Obj = { kind: "status-update", status: { state: "working", message: { kind: "message", parts: [{ kind: "data", data: {} }, sentPart({ text: "Looking." })] } } };
    const both: Obj = { functionCall: { id: "c1", name: "lookup", args: {} }, functionResponse: { id: "c1", name: "lookup", response: { ok: true } }, thought: true };
    const out = drive([relayed(status, [], { content: { role: "model", parts: [both, { text: "Looking.", thought: true }] } })]);
    expect(out.flatMap((e) => (e.type === "reasoning.delta" ? [[e.delta, e.providerMetadata]] : []))).toEqual([["Looking.", mark("working")]]);
  });

  it("an oversized record maps the event as one without a match, with no error", () => {
    const parts: JsonValue[] = Array.from({ length: 200_000 }, () => ({ kind: "data" }));
    for (const response of [
      { kind: "status-update", status: { state: "working", message: { kind: "message", parts } } },
      { kind: "task", artifacts: [{ artifactId: "a-1", parts }], status: { state: "working" } },
    ] as Obj[]) {
      const out = drive([relayed(response, ["Looking."])]);
      expect(out.some((e) => e.type === "error")).toBe(false);
      expect(reasoning(out)).toEqual([["Looking.", undefined]]);
    }
  });

  it("marks nothing when the parts cannot be matched to the status as sent, or the status is not in progress (negative controls)", () => {
    const one = statusUpdate("working", [{ text: "Looking." }]);
    const cases: Array<[string, Obj]> = [
      ["another number of parts", relayed(one, ["Look", "ing."])],
      ["a part added after the match", relayed(one, ["Looking.", "Added."])],
      ["a part skipped after the match", relayed(statusUpdate("working", [{ text: "Looking." }, { text: "Skipped." }]), ["Looking."])],
      ["no a2a:response", relayed(one, ["Looking."], { customMetadata: { note: 1 } })],
      ["no customMetadata", relayed(one, ["Looking."], { customMetadata: null })],
      ["a2a:response is not an object", relayed(one, ["Looking."], { customMetadata: { "a2a:response": "working" } })],
      ["completed", relayed(statusUpdate("completed", [{ text: "Looking." }]), ["Looking."])],
      ["input-required", relayed(statusUpdate("input-required", [{ text: "Looking." }]), ["Looking."])],
      ["an artifact update", relayed({ kind: "artifact-update", taskId: "task-1", artifact: { artifactId: "a-1", parts: [sentPart({ text: "Looking." })] } }, ["Looking."])],
      ["failed", relayed(statusUpdate("failed", [{ text: "Looking." }]), ["Looking."])],
      ["no kind", relayed({ status: { state: "working", message: message([{ text: "Looking." }]) } }, ["Looking."])],
      ["the a2a-sdk 1.x state beside a kind", relayed(statusUpdate("TASK_STATE_WORKING", [{ text: "Looking." }]), ["Looking."])],
      ["the a2a-sdk 1.x spelling", relayed({ status: { state: "TASK_STATE_WORKING", message: { messageId: "m-1", role: "ROLE_AGENT", parts: [{ text: "Looking." }] } } }, ["Looking."])],
      ["a message", relayed({ ...message([{ text: "Looking." }]), status: { state: "working", message: message([{ text: "Looking." }]) } }, ["Looking."])],
    ];
    for (const [label, native] of cases) for (const [, meta] of reasoning(drive([native]))) expect(meta, label).toBeUndefined();
    for (const [label, native] of cases) expect(reasoning(drive([native])).length, label).toBeGreaterThan(0);
  });

  it("does not mark a model's own thought, and text the relay did not mark stays text", () => {
    expect(reasoning(drive([{ invocationId: "inv-1", author: "agent", content: { role: "model", parts: [{ text: "Thinking.", thought: true }] } }]))).toEqual([["Thinking.", undefined]]);
    const out = drive([relayed(statusUpdate("working", [{ text: "Looking." }]), [], { content: { role: "model", parts: [{ text: "Looking.", thought: false }] } })]);
    expect(out.some((e) => e.type.startsWith("reasoning."))).toBe(false);
    expect(JSON.stringify(out)).not.toContain("remoteTaskState");
  });
});
