/**
 * vectors.ts: cases as data, for a client or server in another language. What
 * each expects is computed by core, and written out in packages/core/schema.
 */
import { AGJSON_VERSION, checkAgInput, ingestAgEvents, type JsonValue, readStoredAgMessages, reduce } from "@silverprotocol/core";

type Body = { type: string; [k: string]: JsonValue };
const text = (words: string): JsonValue => ({ type: "text", text: words });
const start: Body = { type: "turn.start", turnId: "t1", threadId: "h1" };
const message: Body = { type: "message.start", id: "m1", role: "assistant", turnId: "t1", threadId: "h1" };
const words = (...parts: string[]): Body[] => [{ type: "text.start", id: "b1", messageId: "m1" }, ...parts.map((delta): Body => ({ type: "text.delta", id: "b1", delta })), { type: "text.end", id: "b1" }];
const end: Body = { type: "message.end", id: "m1" };
const done: Body = { type: "turn.done", turnId: "t1", finishReason: "stop", outcome: { type: "success" } };
const call: Body = { type: "tool.start", toolCallId: "c1", name: "search", messageId: "m1" };
const later: JsonValue = { type: "hologram", beam: 1 };

/** Events by name; `seq` is given where a case is about it. */
const FOLDS: { [name: string]: Body[] } = {
  "an answer in pieces": [start, message, ...words("Hel", "lo"), end, done],
  "a tool with a result": [start, message, call, { type: "tool.args.assembled", toolCallId: "c1", input: { q: "x" } }, end, { type: "tool.done", toolCallId: "c1", messageId: "m2", outcome: "ok", content: [text("found")] }, done],
  "a result that is replaced": [start, message, call, { type: "tool.done", toolCallId: "c1", outcome: "ok", content: [text("half")], more: true, structuredContent: { n: 1 } }, { type: "tool.done", toolCallId: "c1", outcome: "ok", content: [text("all")] }, end, done],
  "a question": [start, message, call, end, { type: "turn.done", turnId: "t1", finishReason: "tool-calls", outcome: { type: "paused", asks: [{ askId: "a1", kind: "approval", toolCallId: "c1" }] } }],
  "a failure": [start, { type: "turn.error", turnId: "t1", message: "no" }],
  "a stop": [start, message, ...words("Hel"), { type: "turn.abort", turnId: "t1", reason: "cancelled" }],
  "shared state": [start, { type: "state.snapshot", snapshot: { a: 1, b: { c: 1 } } }, { type: "state.delta", patch: { b: { d: 2 } } }, { type: "state.delta", patch: [{ op: "replace", path: "/a", value: 2 }] }],
  "a change to the state that fails": [start, { type: "state.snapshot", snapshot: {} }, { type: "state.delta", patch: [{ op: "remove", path: "/none" }] }, message],
  "an event of a later version": [start, { type: "later.event", x: 1 }, message, ...words("a"), end, done],
  "an event is missing": [start, { ...message, seq: 2 }, { ...end, seq: 3 }],
  "an event comes twice": [start, message, { ...message, seq: 1 }],
  "a snapshot after a gap": [start, { ...message, seq: 5 }, { type: "messages.snapshot", seq: 6, messages: [{ id: "m1", role: "assistant", content: [text("whole")], turnId: "t1", threadId: "h1" }] }],
  "a state alone after a gap": [start, { ...message, seq: 5 }, { type: "state.snapshot", seq: 6, snapshot: { a: 1 } }],
  "a snapshot with a block of a later version": [{ type: "messages.snapshot", messages: [{ id: "m1", role: "assistant", content: [text("a"), later, { type: "tool-result", toolCallId: "c1", content: [later, text("b")] }] }] }],
  "a result with a block of a later version": [start, message, call, { type: "tool.done", toolCallId: "c1", outcome: "ok", content: [later, text("b")] }, end, done],
  "a report on inputs, and an older one after it": [{ ...start, inputIds: ["i1"] }, done, { type: "input.update", threadId: "h1", inputs: [{ inputId: "i1", reportNumber: 2, asks: [], running: [] }] }, { type: "input.update", threadId: "h1", inputs: [{ inputId: "i1", reportNumber: 1, running: [{ id: "w1" }] }] }],
  "work that ends after its call": [start, message, call, { type: "tool.done", toolCallId: "c1", outcome: "ok", content: [text("started")] }, end, done, { type: "tool.late.result", threadId: "h1", toolCallId: "c1", status: "completed", content: [text("ready")] }],
};

const envelope = { protocol: "agjson", version: AGJSON_VERSION, threadId: "h1", turnId: "t1" };
const said: JsonValue = { id: "u1", role: "user", content: [text("hi")] };
const yes: JsonValue = { askId: "a1", status: "resolved" };
/** Two answers to one question. A receiver refuses it, and a JSON Schema can't say so: it stands among the inputs alone. */
const TWICE: JsonValue = { ...envelope, kind: "send", inputId: "i1", forInputId: "i0", answers: [yes, yes] };
const INPUTS: { [k: string]: JsonValue }[] = [
  { ...envelope, kind: "start", messages: [said] },
  { ...envelope, kind: "send", inputId: "i1", messages: [said] },
  { ...envelope, kind: "send", inputId: "i1", forInputId: "i0", answers: [yes], results: [{ toolCallId: "c1", content: [] }] },
  { ...envelope, kind: "stop", inputId: "i1", target: { type: "inputs", inputIds: ["i0"] } },
  { ...envelope, kind: "stop", inputId: "i1", target: { type: "thread" } },
  { ...envelope, kind: "interject", inputId: "i1", intoInputId: "i0", messages: [said] },
  { ...envelope, kind: "start", messages: [said], later: 1 },
  { ...envelope, kind: "start", messages: [said], capabilities: { later: 1 }, metadata: { a: 1 } },
  { ...envelope, kind: "send", inputId: "i1" },
  { ...envelope, kind: "send", inputId: "i1", messages: [] },
  { ...envelope, kind: "send", inputId: "i1", forInputId: "i0", messages: [], answers: [] },
  { ...envelope, kind: "send", inputId: "i1", forInputId: "i0", messages: [], answers: [yes] },
  { ...envelope, kind: "send", inputId: "i1", answers: [yes] },
  { ...envelope, kind: "send", inputId: "i1", answers: [] },
  { ...envelope, kind: "send", inputId: "i1", answers: [], results: [] },
  { ...envelope, kind: "send", inputId: "i1", messages: [said], answers: [] },
  { ...envelope, kind: "send", inputId: "i1", forInputId: "i0" },
  { ...envelope, kind: "send", inputId: "i1", forInputId: "i0", messages: [said] },
  { ...envelope, kind: "send", inputId: "i1", forInputId: "i0", answers: [] },
  { ...envelope, kind: "send", inputId: "i 1", messages: [said] },
  { ...envelope, kind: "stop", inputId: "i1", target: { type: "inputs", inputIds: [] } },
  { ...envelope, kind: "resume", answers: [yes] },
  { ...envelope, kind: "send", inputId: "i1", forInputId: "i0", answers: [{ askId: "a1", status: "maybe" }] },
  { ...envelope, kind: "send", inputId: "i1", forInputId: "i0", answers: [{ askId: "a1", status: "declined", grantModeId: "g" }] },
  { ...envelope, kind: "start", messages: [{ id: "u1", role: "user", content: [later] }] },
  { ...envelope, kind: "start", messages: [said], require: ["messages"] },
  { ...envelope, kind: "start", messages: [said], require: [] },
  { ...envelope, kind: "start", messages: [said], require: ["later", "later"] },
  { ...envelope, version: "2.0.0", kind: "start", messages: [said] },
  { ...envelope, protocol: "other", kind: "start", messages: [said] },
];

const action = { surface: "a2ui", surfaceId: "s", a2uiMessage: "action", name: "n", sourceComponentId: "c", timestamp: "t", context: {} };
const problem = { surface: "a2ui", a2uiMessage: "error", code: "VALIDATION_FAILED", message: "m", path: "/a", surfaceId: "s" };
const SCHEMA: { type: string; value: JsonValue; valid: boolean }[] = [
  { type: "AgEvent", value: { type: "message.remove", seq: 0, id: "*" }, valid: false },
  { type: "AgEvent", value: { type: "message.remove", seq: 0, id: "*", turnId: "t" }, valid: true },
  { type: "AgEvent", value: { type: "memory.write", seq: 0, scope: "thread", value: 1 }, valid: true },
  { type: "AgEvent", value: { type: "memory.write", seq: 0, scope: "thread", value: 1, patch: [] }, valid: false },
  { type: "AgEvent", value: { type: "memory.write", seq: 0, scope: "thread" }, valid: false },
  { type: "AgEvent", value: { type: "ext.acme.note", seq: 0, anything: [1] }, valid: true },
  { type: "AgEvent", value: { type: "ext.acme", seq: 0 }, valid: false },
  { type: "AgSurfaceInteraction", value: action, valid: true },
  { type: "AgSurfaceInteraction", value: { ...action, wantResponse: true }, valid: false },
  { type: "AgSurfaceInteraction", value: { ...action, wantResponse: true, actionId: "a" }, valid: true },
  { type: "AgSurfaceInteraction", value: problem, valid: true },
  { type: "AgSurfaceInteraction", value: { ...problem, functionCallId: "f" }, valid: false },
  { type: "AgHitlAnswer", value: { askId: "a", status: "resolved", grantModeId: "g" }, valid: true },
  { type: "AgInputReceipt", value: { status: "rejected", rejection: { class: "not-open" } }, valid: true },
  { type: "AgInputReceipt", value: { status: "rejected", rejection: { class: "malformed", path: [] } }, valid: true },
  { type: "AgInputReceipt", value: { status: "rejected", rejection: { class: "malformed" } }, valid: false },
  { type: "AgInputReceipt", value: { status: "held", rejection: { class: "not-open" } }, valid: false },
  { type: "AgInputReceipt", value: { status: "accepted", inputId: "i1", stopped: [{ inputId: "a", takenBack: true }] }, valid: true },
];

export interface Vectors {
  description: string;
  version: string;
  /** Fold `events` and compare. */
  fold: { name: string; events: JsonValue[]; result: JsonValue; needsResync: boolean }[];
  /** Judge `value` as a receiver that says nothing about itself. */
  input: { value: JsonValue; verdict: JsonValue }[];
  /** Read `records`: what remains, and what is reported missing. */
  read: { records: JsonValue[]; messages: JsonValue; reports: JsonValue }[];
  /** Whether `value` fits the type of that name. */
  schema: { type: string; value: JsonValue; valid: boolean }[];
}

const plain = (v: unknown): JsonValue => JSON.parse(JSON.stringify(v)) as JsonValue;

export function buildVectors(): Vectors {
  const records: JsonValue[] = [
    { id: "m1", role: "assistant", later: 1, content: [text("a"), later, { type: "tool-result", toolCallId: "c1", outcome: "error", content: [text("b"), later] }, text("c")] },
    { id: "m2", role: "robot", content: [] },
    { id: "m3", role: "user", content: [{ type: "text", text: "a", phase: "later" }] },
  ];
  const { value: messages, reports } = readStoredAgMessages(records);
  return {
    description: "Cases as data for a program in another language. An event that does not fit the schema is given to the fold as it came: a consumer ignores it and keeps its place in the order.",
    version: AGJSON_VERSION,
    fold: Object.entries(FOLDS).map(([name, bodies]) => {
      const events = bodies.map((body, i): JsonValue => ({ seq: i, ...body }));
      const { result, needsResync } = reduce(ingestAgEvents(events));
      return { name, events, result: plain(result), needsResync };
    }),
    input: [...INPUTS, TWICE].map((value) => {
      const verdict = checkAgInput(value);
      return { value, verdict: verdict.ok ? { ok: true } : plain(verdict) };
    }),
    read: [{ records, messages: plain(messages), reports: plain(reports) }],
    schema: [...SCHEMA, ...INPUTS.map((value) => ({ type: "AgInput", value, valid: checkAgInput(value, { implements: ["messages"] }).ok }))],
  };
}
