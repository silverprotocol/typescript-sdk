/**
 * text-rules.test.ts: the rules of the specification that bind a reader, a reducer and the check of an input, one test for each
 * rule, named by the place where the text states it. They are written from the text and not from the code, so they say what
 * the text says also where another test already holds it.
 */
import { describe, expect, it } from "vitest";
import { AGJSON_VERSION, type AgEvent, type AgReduceResult, type JsonValue } from "./agjson.js";
import { ingestAgEvents } from "./ingest.js";
import { checkAgInput } from "./input-check.js";
import { inputStanding } from "./input-standing.js";
import { readStoredAgMessage } from "./record.js";
import { Reducer } from "./reduce.js";

type Obj = { [member: string]: unknown };
/** Equal as JSON: a member that is undefined is one that isn't there. */
const t = (what: string, got: unknown, want: unknown): void => expect(JSON.parse(JSON.stringify(got ?? null)), what).toEqual(JSON.parse(JSON.stringify(want ?? null)));
const N = (events: Obj[], from = 0): Obj[] => events.map((e, i) => ({ seq: from + i, ...e }));
/** What a reader has of these events: the fold, the two parts of the resync condition, and the omissions. */
const F = (events: Obj[]) => {
  const r = new Reducer();
  for (const e of ingestAgEvents(events as JsonValue[])) r.push(e);
  // Read by hand below, so without the types: a wrong path is a red test.
  return { ...r.result(), rs: r.resync, om: r.omissions } as unknown as { messages: any[]; turns: any[]; inputs: any[]; lateResults: any[]; memory: any[]; state: unknown; rs: any; om: unknown[] };
};
const T = (id = "t", m: Obj = {}): Obj => ({ type: "turn.start", turnId: id, threadId: "h", ...m });
const M = (id: string, m: Obj = {}): Obj => ({ type: "message.start", id, turnId: "t", threadId: "h", role: "assistant", ...m });
const E = (id: string): Obj => ({ type: "message.end", id });
const X = (id: string, m: Obj = {}): Obj => ({ type: "text.start", id, ...m });
const D = (id: string, delta: string): Obj => ({ type: "text.delta", id, delta });
const S = (patch: unknown): Obj => ({ type: "state.delta", patch });
const SS = (snapshot: unknown): Obj => ({ type: "state.snapshot", snapshot });
const snap = (m: Obj = {}): Obj => ({ type: "messages.snapshot", messages: [], ...m });
const U = (inputs: Obj[], m: Obj = {}): Obj => ({ type: "input.update", threadId: "h", inputs, ...m });
const L = (m: Obj): Obj => ({ type: "tool.late.result", threadId: "h", toolCallId: "c", status: "completed", ...m });
const DONE: Obj = { type: "turn.done", turnId: "t", outcome: { type: "success" }, finishReason: "stop" };
const [CLEAN, MSG, ST, BOTH] = [
  [false, false],
  [true, false],
  [false, true],
  [true, true],
].map(([messages, state]) => ({ messages, state }));
const txt = (r: { messages: any[] }): string[] => r.messages.map((m) => `${m.id}:${m.content.map((b: any) => b.text ?? b.type).join("+")}`);
const Z = { type: "hologram" };
const K = { type: "text", text: "k" };

describe("the fold", () => {
  it("§5.0 INV-TURN: a later turn.start", () => {
    t("later turn.start: thread, trigger replaced, inputIds only if none", F(N([T("t", { trigger: { kind: "user" }, inputIds: ["a"] }), T("t", { threadId: "h2", trigger: { kind: "cron" }, inputIds: ["b"] })])).turns, [
      { turnId: "t", threadId: "h2", trigger: { kind: "cron" }, inputIds: ["a"] },
    ]);
    t("later turn.start fills inputIds", F(N([T(), T("t", { inputIds: ["b"] })])).turns[0].inputIds, ["b"]);
  });
  it("§5 Message partitioning: the message that a block goes to", () => {
    t("messageId of an open message of the turn, whatever the candidate", txt(F(N([T(), M("a"), M("b"), X("x", { messageId: "a", candidateIndex: 3 }), D("x", "1")]))), ["a:1", "b:"]);
    for (const [w, evs] of [
      ["ended", [T(), M("a"), E("a"), M("b"), X("x", { messageId: "a" })]],
      ["of another turn", [T("u"), M("a", { turnId: "u" }), T(), M("b"), X("x", { messageId: "a", turnId: "t" })]],
      ["of a snapshot", [snap({ messages: [{ id: "a", role: "assistant", turnId: "t", content: [] }], turns: [{ turnId: "t", threadId: "h" }] }), M("b"), X("x", { messageId: "a", turnId: "t" })]],
      ["built by a tool.done", [T(), M("b"), { type: "tool.done", toolCallId: "c", messageId: "r", content: [], turnId: "t" }, X("x", { messageId: "r" })]],
    ] as [string, Obj[]][]) {
      const r = F(N(evs));
      t(`messageId ${w}: resync, attaches nowhere`, [r.rs, r.messages.flatMap((m) => m.content).filter((b) => b.type === "text").length], [MSG, 0]);
    }
    t("an unknown messageId goes to the newest open one", txt(F(N([T(), M("a"), M("b"), X("x", { messageId: "zz" }), D("x", "1")]))), ["a:", "b:1"]);
    {
      const r = F(N([T(), M("a"), M("b"), E("b"), X("x")]));
      t("newest has ended, an earlier one is open: resync", [r.rs, txt(r)], [MSG, ["a:", "b:"]]);
    }
    {
      const r = F(N([T(), M("a"), M("b"), E("b"), { type: "tool.done", toolCallId: "c", content: [] }]));
      t("tool.done without messageId, newest ended: resync or own message", r.rs.messages || r.messages.length > 2, true);
    }
    t("after a remove the pointer goes back and that message is open", txt(F(N([T(), M("a"), M("b"), { type: "message.remove", id: "b", turnId: "t" }, X("x"), D("x", "1"), X("y", { messageId: "a" }), D("y", "2")]))), [
      "a:1+2",
    ]);
    {
      const r = F(N([T(), M("a"), E("a"), M("b"), { type: "message.remove", id: "b", turnId: "t" }, X("x")]));
      t("after a remove with only ended ones: resync", r.rs, MSG);
    }
  });
  it("§5.0 INV-SEQ: the two parts of the resync condition", () => {
    const base = N([T(), SS({ n: 1 })]);
    t("gap with a state copy: both parts", F([...base, { ...M("a"), seq: 5 }]).rs, BOTH);
    t("gap with state null: both parts", F([...N([T(), SS(null)]), { ...M("a"), seq: 5 }]).rs, BOTH);
    t("gap without a state copy: messages only", F([...N([T()]), { ...M("a"), seq: 5 }]).rs, MSG);
    t("repeated seq with a copy: both", F([...base, { ...M("a"), seq: 1 }]).rs, BOTH);
    {
      const r = F([...N([T()]), { ...M("a"), seq: 5 }, { ...SS({ z: 1 }), seq: 6 }]);
      t("parked: a state.snapshot folds and leaves the message part", [r.rs, r.state], [MSG, { z: 1 }]);
    }
    {
      const g = [...base, { ...M("a"), seq: 5 }];
      t("both snapshots one after the other clear, messages first", F([...g, { ...snap(), seq: 6 }, { ...SS({ q: 1 }), seq: 7 }]).rs, CLEAN);
      t("state first", F([...g, { ...SS({ q: 1 }), seq: 6 }, { ...snap(), seq: 7 }]).rs, CLEAN);
      t("with a gap between them the second sets both, clears its own", F([...g, { ...snap(), seq: 6 }, { ...SS({ q: 1 }), seq: 9 }]).rs, MSG);
      t("across a gap itself: clears only its own", F([...g, { ...snap(), seq: 9 }]).rs, ST);
      t("second at seq 0", F([...g, { ...snap(), seq: 6 }, { ...SS({ q: 1 }), seq: 0 }]).rs, CLEAN);
    }
    {
      const r = F([...base, { ...snap({ messages: [{ id: "z", role: "user", content: [] }] }), seq: 1 }]);
      t("a snapshot at a repeated seq isn't folded", [r.rs, r.messages.length], [BOTH, 0]);
    }
    {
      const r = F([...base, { ...SS({ n: 2 }), seq: 1 }]);
      t("a state.snapshot at a repeated seq", [r.rs, r.state], [BOTH, { n: 1 }]);
    }
    {
      const r = F([...N([T()]), { ...SS({ n: 2 }), seq: 0 }]);
      t("a state.snapshot at seq 0 folds", [r.rs, r.state], [CLEAN, { n: 2 }]);
    }
    {
      const r = F(N([T(), { ...SS({ n: 2 }), seq: 1 }, { ...SS({ n: 3 }), seq: 1 }]));
      t("third state event without... second kind sets the state part", r.rs.state, true);
    }
    {
      const err = N([T(), SS({ n: 1 }), S([{ op: "remove", path: "/zz" }]), M("a"), X("x"), D("x", "on"), S([{ op: "replace", path: "/n", value: 9 }])]);
      const r = F(err);
      t("a bad state.delta: state part, the messages go on, later deltas aren't applied", [r.rs, txt(r), r.state], [ST, ["a:on"], { n: 1 }]);
      const q = F([...err, { ...SS({ n: 5 }), seq: 7 }, { ...S([{ op: "replace", path: "/n", value: 6 }]), seq: 8 }]);
      t("a state.snapshot alone ends it", [q.rs, q.state], [CLEAN, { n: 6 }]);
      t("a messages.snapshot doesn't", F([...err, { ...snap(), seq: 7 }]).rs, ST);
    }
    for (const [p, before, want] of [
      ["x", undefined, false],
      [3, undefined, false],
      [true, undefined, false],
      [null, undefined, false],
      [[], undefined, false],
      [{}, undefined, true],
      [{ a: 1 }, undefined, true],
      [[{ op: "add", path: "/a", value: 1 }], undefined, true],
    ]) {
      const r = F([...N([T()]), { ...M("a"), seq: 5 }, { ...S(p), seq: 6 }]);
      t(`parked, no copy, discards state.delta ${JSON.stringify(p)}`, r.rs.state, want);
    }
    {
      const r = F([...N([T(), SS({ a: 1 })]), { ...M("a"), seq: 9 }, { ...SS({ a: 1 }), seq: 10 }, { ...S({}), seq: 11 }]);
      t("parked, an object as copy: {} changes nothing", r.rs, MSG);
      const q = F([...N([T(), SS([1])]), { ...M("a"), seq: 9 }, { ...SS([1]), seq: 10 }, { ...S({}), seq: 11 }]);
      t("parked, an array as copy: {} sets the state part", q.rs, BOTH);
    }
    t("the delta that reveals the gap counts too", F([...N([T()]), { ...S({ a: 1 }), seq: 5 }]).rs, BOTH);
    {
      const r = F([...N([T()]), { ...M("a"), seq: 5 }, { ...snap(), seq: 6 }, { ...M("b"), seq: 9 }]);
      t("a new gap parks again", r.rs, MSG);
    }
    {
      const r = F(N([T(), { type: "state.snapshot" }]));
      t("a state.snapshot that can't be read sets the state part", r.rs, ST);
    }
    {
      const r = F(N([T(), { type: "messages.snapshot", messages: [{ nothing: 1 }] }, M("a")]));
      t("a messages.snapshot with nothing readable: message part, keeps its slot", r.rs, MSG);
    }
    t("an ext event sets nothing", F(N([T(), { type: "ext.agjson.ignored", ignoredType: "messages.snapshot" }])).rs, CLEAN);
  });
  it("§5 memory.write: a patch that changes nothing, and one that fails", () => {
    {
      const r = F(N([{ type: "memory.write", scope: "thread", key: "k", patch: [] }]));
      t("an empty patch on nothing: no record, no resync", [r.memory, r.rs], [[], CLEAN]);
    }
    t("a bad memory patch sets the message part", F(N([{ type: "memory.write", scope: "thread", key: "k", patch: [{ op: "remove", path: "/a" }] }])).rs, MSG);
  });
  it("§5 subagent.start: a parent that is unknown or closed", () => {
    {
      const r = F(N([{ type: "subagent.start", turnId: "n", parentTurnId: "zz" }]));
      t("an unknown parent: held, no record made up", [r.turns, r.rs], [[], CLEAN]);
      const q = F(N([{ type: "subagent.start", turnId: "n", parentTurnId: "zz" }, T()]));
      t("the first known thread gives the held one its thread", q.turns.map((x) => [x.turnId, x.parentTurnId, x.threadId]).sort(), [
        ["n", "zz", "h"],
        ["t", null, "h"],
      ]);
    }
    {
      const r = F(N([T(), DONE, { type: "subagent.start", turnId: "n", parentTurnId: "t" }]));
      t("a closed parent opens the nested turn all the same", [r.turns.length, r.turns[1].threadId, r.turns[0].outcome, r.rs], [2, "h", { type: "success" }, CLEAN]);
    }
  });
  it("§5 tool.start, and a kept-open result across a snapshot", () => {
    {
      const r = F(N([T(), M("a"), { type: "tool.start", toolCallId: "c", name: "f", dynamic: true, requiresApproval: true, longRunning: true, index: 4 }]));
      t("tool.start: input {}, and the event's own flags stay out", r.messages[0].content, [{ type: "tool-call", toolCallId: "c", name: "f", input: {} }]);
    }
    {
      const pre = [T(), M("a"), { type: "tool.start", toolCallId: "c", name: "f" }, { type: "tool.done", toolCallId: "c", messageId: "r", content: [{ type: "text", text: "1" }], more: true }];
      const kept = F(N(pre)).messages;
      const r = F(N([...pre, snap({ messages: kept, turns: [{ turnId: "t", threadId: "h" }] }), { type: "tool.done", toolCallId: "c", messageId: "r", content: [{ type: "text", text: "2" }], turnId: "t" }]));
      t("a snapshot ends a kept-open result: a second block lands, no resync", [r.messages.find((m) => m.id === "r").content.length, r.rs], [2, CLEAN]);
    }
  });
  it("§5 message.metadata and turn.done: a message that has ended", () => {
    {
      const r = F(N([T(), M("a"), M("b"), E("b"), { type: "message.metadata", metadata: { k: 1 }, turnId: "t" }, X("x", { messageId: "a" }), D("x", "1")]));
      t("message.metadata when the newest has ended: changes nothing", [r.messages.map((m) => m.metadata), r.rs, txt(r)], [[null, null], CLEAN, ["a:1", "b:"]]);
    }
    {
      const r = F(N([T(), M("a"), E("a"), { type: "turn.done", turnId: "t", outcome: { type: "success" }, finishReason: "stop", messageMetadata: { k: 1 } }]));
      t("turn.done's messageMetadata without a name, the message ended: nowhere", r.messages[0].messageMetadata, undefined);
      const q = F(N([T(), M("a"), E("a"), { type: "turn.done", turnId: "t", messageId: "a", outcome: { type: "success" }, finishReason: "stop", messageMetadata: { k: 1 } }]));
      t("with a name it lands", q.messages[0].messageMetadata, { k: 1 });
    }
  });
  it("§5: events for a block that nobody holds", () => {
    {
      const r = F(
        N([
          T(),
          M("a"),
          D("zz", "x"),
          { type: "text.end", id: "zz" },
          { type: "reasoning.delta", id: "zz", delta: "x" },
          { type: "reasoning.end", id: "zz" },
          { type: "tool.args.assembled", toolCallId: "zz", input: 1 },
          X("x"),
          { type: "reasoning.delta", id: "x", delta: "no" },
          D("x", "1"),
        ]),
      );
      t("deltas for unknown ids or another type: unchanged, no resync", [txt(r), r.rs], [["a:1"], CLEAN]);
    }
  });
  it("§5 input.update and the inputs of a snapshot", () => {
    {
      const r = F(
        N([
          U([{ inputId: "i", reportNumber: 3, turnIds: ["t"], running: [], read: true }], { turnId: "ghost" }),
          U([
            { inputId: "i", reportNumber: 2, turnIds: ["x"] },
            { inputId: "j", reportNumber: 0 },
          ]),
          U([{ inputId: "i", reportNumber: 3, turnIds: ["y"] }]),
        ]),
      );
      t(
        "the greater number wins, whole; a turnId on it is ignored",
        [r.inputs, r.turns, r.rs],
        [
          [
            { inputId: "i", reportNumber: 3, turnIds: ["t"], running: [], read: true, threadId: "h" },
            { inputId: "j", reportNumber: 0, threadId: "h" },
          ],
          [],
          CLEAN,
        ],
      );
      const q = F(N([U([{ inputId: "i", reportNumber: 3, running: [], read: true }]), U([{ inputId: "i", reportNumber: 4 }])]));
      t("what a newer report leaves out is gone", q.inputs, [{ inputId: "i", reportNumber: 4, threadId: "h" }]);
    }
    {
      const r = F(
        N([
          U([
            { inputId: "i", reportNumber: 5, asks: [] },
            { inputId: "k", reportNumber: 1 },
          ]),
          snap({
            inputs: [
              { inputId: "i", reportNumber: 4, threadId: "h" },
              { inputId: "n", reportNumber: 0, threadId: "h" },
            ],
          }),
        ]),
      );
      t("a snapshot's inputs: a greater held one stays, an unnamed one goes", r.inputs.map((x) => [x.inputId, x.reportNumber]).sort(), [
        ["i", 5],
        ["n", 0],
      ]);
      t("a snapshot without inputs keeps them", F(N([U([{ inputId: "i", reportNumber: 5 }]), snap()])).inputs.length, 1);
    }
  });
  it("§5 tool.late.result", () => {
    {
      const r = F(N([L({}), L({ resultMessageId: "r", status: "failed" }), L({ status: "stopped" }), snap()]));
      t(
        "late results by (call, message), whole; a snapshot without them keeps them",
        [r.lateResults.map((x) => [x.resultMessageId ?? null, x.status]), r.rs, r.turns],
        [
          [
            [null, "stopped"],
            ["r", "failed"],
          ],
          CLEAN,
          [],
        ],
      );
      t("a snapshot's lateResults replace", F(N([L({}), snap({ lateResults: [] })])).lateResults ?? [], []);
    }
  });
  it("§5.0 INV-SEQ: the omission part, and §0.2 Records in an event", () => {
    {
      const r = F(N([T(), M("a"), { type: "tool.done", toolCallId: "c", messageId: "r", content: [Z, { type: "text", text: "k" }], more: true }]));
      t("an unknown part of a result: the rest folds, one entry, no resync", [r.messages.at(-1).content[0].content, r.om.length, r.rs], [[{ type: "text", text: "k" }], 1, CLEAN]);
      const q = F(N([T(), M("a"), { type: "tool.done", toolCallId: "c", messageId: "r", content: [Z], more: true }, { type: "tool.done", toolCallId: "c", messageId: "r", content: [], outcome: "ok" }]));
      t("a result that replaces it drops the entry", q.om.length, 0);
    }
    {
      const bad = { id: "z", role: "assistant", turnId: "t", content: [Z, { type: "text", text: "k" }] };
      const r = F(N([snap({ messages: [bad, { id: 5 }] })]));
      t("a snapshot's unreadable part and message: two entries", [r.messages.length, r.om.length, r.rs], [1, 2, CLEAN]);
      t("remove drops the message's entry", F(N([snap({ messages: [bad] }), { type: "message.remove", id: "z", turnId: "t" }])).om.length, 0);
      t("the next snapshot drops them", F(N([snap({ messages: [bad] }), snap()])).om.length, 0);
      t("artifacts' entries stay when a snapshot has none", F(N([snap({ artifacts: [{ artifactId: "x", turnId: "t", threadId: "h", parts: [Z] }] }), snap()])).om.length, 1);
      t("artifact.start drops them", F(N([snap({ artifacts: [{ artifactId: "x", turnId: "t", threadId: "h", parts: [Z] }] }), { type: "artifact.start", artifactId: "x", turnId: "t", threadId: "h" }])).om.length, 0);
      t("while parked no entry comes in", F([...N([T()]), { ...M("a"), seq: 7 }, { type: "tool.done", toolCallId: "c", messageId: "r", turnId: "t", content: [Z], seq: 8 }]).om.length, 0);
    }
    {
      const r = F(N([T("t"), T("t 1"), M("a", { turnId: "t 1" }), DONE, X("x", { turnId: "t 1" }), D("x", "1")]));
      t("a turn that closes doesn't close one whose id begins like it", [r.rs, txt(r)], [CLEAN, ["a:1"]]);
    }
  });
});

describe("the check of an input", () => {
  const env = { protocol: "agjson", version: AGJSON_VERSION, threadId: "h", turnId: "t" };
  const msg = { id: "m", role: "user", content: [{ type: "text", text: "x" }] };
  const send = (m: Obj): Obj => ({ ...env, kind: "send", inputId: "i", ...m });
  it.each<[string, Obj, "ok" | unknown[]]>([
    ["a message", send({ messages: [msg] }), "ok"],
    ["none of the three", send({}), ["malformed", []]],
    ["an empty list of messages alone", send({ messages: [] }), ["malformed", ["messages"]]],
    ["answers without forInputId", send({ answers: [{ askId: "a", status: "resolved" }] }), ["malformed", ["forInputId"]]],
    ["results without forInputId", send({ results: [{ toolCallId: "c", content: [] }] }), ["malformed", ["forInputId"]]],
    ["answers", send({ forInputId: "j", answers: [{ askId: "a", status: "resolved" }] }), "ok"],
    [
      "two answers to one ask",
      send({
        forInputId: "j",
        answers: [
          { askId: "a", status: "resolved" },
          { askId: "b", status: "resolved" },
          { askId: "a", status: "declined" },
        ],
      }),
      ["malformed", ["answers", 2, "askId"]],
    ],
    ["no inputId on a send", { ...env, kind: "send", messages: [msg] }, ["malformed", ["inputId"]]],
    ["forInputId alone", send({ forInputId: "j" }), ["malformed", ["forInputId"]]],
    ["forInputId beside a message", send({ forInputId: "j", messages: [msg] }), ["malformed", ["forInputId"]]],
    ["forInputId beside an empty answers", send({ forInputId: "j", answers: [] }), ["malformed", ["forInputId"]]],
    ["forInputId beside a message and an empty answers", send({ forInputId: "j", messages: [msg], answers: [] }), ["malformed", ["forInputId"]]],
    ["forInputId beside empty messages and answers", send({ forInputId: "j", messages: [], answers: [] }), ["malformed", ["forInputId"]]],
    ["an empty answers alone", send({ answers: [] }), ["malformed", ["answers"]]],
    ["an empty results alone", send({ results: [] }), ["malformed", ["results"]]],
    ["an empty answers and an empty results", send({ results: [], answers: [] }), ["malformed", ["answers"]]],
    ["three empty lists", send({ results: [], answers: [], messages: [] }), ["malformed", ["messages"]]],
    ["a message and an empty answers", send({ messages: [msg], answers: [], results: [] }), "ok"],
    ["an answer and an empty messages", send({ forInputId: "j", messages: [], answers: [{ askId: "a", status: "resolved" }] }), "ok"],
    ["an inputId with a space", send({ inputId: "a b", messages: [msg] }), ["malformed", ["inputId"]]],
    ["an inputId of 129", send({ inputId: "a".repeat(129), messages: [msg] }), ["malformed", ["inputId"]]],
    ["an inputId of 128", send({ inputId: "a".repeat(128), messages: [msg] }), "ok"],
    ["an empty inputId", send({ inputId: "", messages: [msg] }), ["malformed", ["inputId"]]],
    ["a bad forInputId", send({ forInputId: "a/b", answers: [{ askId: "a", status: "resolved" }] }), ["malformed", ["forInputId"]]],
    ["an empty threadId", send({ threadId: "", messages: [msg] }), ["malformed", ["threadId"]]],
    ["a stop of inputs", { ...env, kind: "stop", inputId: "i", target: { type: "inputs", inputIds: ["j"] } }, "ok"],
    ["a stop of none", { ...env, kind: "stop", inputId: "i", target: { type: "inputs", inputIds: [] } }, ["malformed", ["target", "inputIds"]]],
    ["a stop with a bad id", { ...env, kind: "stop", inputId: "i", target: { type: "inputs", inputIds: ["j", "?"] } }, ["malformed", ["target", "inputIds", 1]]],
    ["a stop of the thread", { ...env, kind: "stop", inputId: "i", target: { type: "thread" } }, "ok"],
    ["a stop of an unknown target", { ...env, kind: "stop", inputId: "i", target: { type: "zz" } }, ["unknown-value", ["target", "type"]]],
    ["an interject", { ...env, kind: "interject", inputId: "i", intoInputId: "j", messages: [msg] }, "ok"],
    ["an interject without a message", { ...env, kind: "interject", inputId: "i", intoInputId: "j", messages: [] }, ["malformed", ["messages"]]],
    ["an interject with a bad intoInputId", { ...env, kind: "interject", inputId: "i", intoInputId: "", messages: [msg] }, ["malformed", ["intoInputId"]]],
    ["a start needs no inputId", { ...env, kind: "start", messages: [msg] }, "ok"],
    ["an unknown kind", { ...env, kind: "resume", inputId: "i" }, ["unknown-value", ["kind"]]],
    ["another major before a bad kind", { ...env, version: "2.0.0", kind: "zz" }, ["major-mismatch", ["version"]]],
    ["a bad protocol first", { ...env, protocol: "x", version: "2.0.0" }, ["malformed", ["protocol"]]],
    ["require: not a list", send({ require: "messages", messages: [msg] }), ["malformed", ["require"]]],
    ["require: empty", send({ require: [], messages: [msg] }), ["malformed", ["require"]]],
    ["require: twice", send({ require: ["a", "a"], messages: [msg] }), ["malformed", ["require"]]],
    ["require: empty string", send({ require: [""], messages: [msg] }), ["malformed", ["require"]]],
    ["require: unknown names, all named", send({ require: ["zz", "messages", "ext.v.k"], messages: [msg] }), ["not-implemented", ["require"], ["zz", "messages", "ext.v.k"]]],
    ["require before a bad kind", { ...send({ require: ["zz"] }), kind: "zz" }, ["not-implemented", ["require"], ["zz"]]],
    ["version before require", send({ version: "2.0.0", require: [] }), ["major-mismatch", ["version"]]],
  ])("§0.2, §3 and §3.3: %s", (_, input, want) => {
    const read = checkAgInput(input);
    expect(read.ok ? "ok" : [read.code, read.path, ...(read.entries !== undefined ? [read.entries] : [])]).toEqual(want);
  });
});

describe("what an input requires", () => {
  const env = { protocol: "agjson", version: AGJSON_VERSION, threadId: "h", turnId: "t", kind: "send", inputId: "i" };
  const msg = { id: "m", role: "user", content: [{ type: "text", text: "x" }] };
  it.each<[string, Obj, unknown]>([
    ["an empty answers beside a message", { require: ["answers"], messages: [msg], answers: [] }, ["require", 0]],
    ["an empty results, after one that is there", { require: ["messages", "results"], messages: [msg], results: [] }, ["require", 1]],
    ["an empty messages beside an answer", { require: ["messages"], messages: [], forInputId: "j", answers: [{ askId: "a", status: "resolved" }] }, ["require", 0]],
    ["a list with an entry", { require: ["messages"], messages: [msg] }, undefined],
  ])("§3 and §3.3: %s", (_, more, path) => {
    const read = checkAgInput({ ...env, ...more }, { implements: ["messages", "answers", "results"] });
    expect(read.ok ? undefined : [read.code, read.path]).toEqual(path === undefined ? undefined : ["malformed", path]);
  });
});

describe("what a reader makes of a stored message and of an event", () => {
  const broken = { type: "code-result", outcome: "zz" };
  it("§0.2 stored records: what can be read stays, and the reports give back the rest", () => {
    const src = {
      id: "a",
      role: "assistant",
      content: [K, Z, { type: "tool-result", toolCallId: "c", content: [Z, K, { type: "tool-result", toolCallId: "d", content: [broken] }] }, { type: "tool-result", toolCallId: "e", outcome: "zz", content: [] }],
      extra: 1,
      metadata: { "agjson/writer": 7 },
    };
    const before = structuredClone(src),
      r = readStoredAgMessage(src);
    t("a stored message keeps what can be read", r.value, {
      id: "a",
      role: "assistant",
      content: [K, { type: "tool-result", toolCallId: "c", content: [K, { type: "tool-result", toolCallId: "d", content: [] }] }],
      extra: 1,
      metadata: { "agjson/writer": 7 },
    });
    t(
      "each omission with its place",
      r.reports.map((x) => x.path),
      [
        ["content", 1],
        ["content", 2, "content", 0],
        ["content", 2, "content", 2, "content", 0],
        ["content", 3],
      ],
    );
    t("the stored value isn't touched", src, before);
    const back = JSON.parse(JSON.stringify(r.value)) as Obj;
    for (const { path, raw } of r.reports) {
      let at: unknown = back;
      for (const k of path.slice(0, -1)) at = (at as Obj)[k];
      (at as unknown[]).splice(path.at(-1) as number, 0, raw);
    }
    t("the reports put in their places give the stored one again", back, src);
    t("an undefined role: whole", [readStoredAgMessage({ ...src, role: "zz" }).value], [undefined]);
  });
  it.each<[string, Obj, string]>([
    ["an unknown outcome on tool.done: event rule", { type: "tool.done", toolCallId: "c", content: [K], outcome: "zz" }, "ext.agjson.ignored"],
    ["a list that is none", { type: "messages.snapshot", messages: {} }, "ext.agjson.ignored"],
    ["nothing readable", { type: "messages.snapshot", messages: [{ id: 1 }] }, "ext.agjson.ignored"],
    ["an empty message counts as read", { type: "messages.snapshot", messages: [{ id: "a", role: "assistant", content: [Z] }] }, "messages.snapshot"],
    ["a bad turn record", { type: "messages.snapshot", messages: [], turns: [{ turnId: 1 }] }, "ext.agjson.ignored"],
    ["content.block with a result that is readable in part only", { type: "content.block", block: { type: "tool-result", toolCallId: "c", content: [Z] } }, "ext.agjson.ignored"],
    ["artifact.delta with an unknown part", { type: "artifact.delta", artifactId: "a", part: Z }, "ext.agjson.ignored"],
    ["a snapshot whose artifact fails outside its parts", { type: "messages.snapshot", messages: [], artifacts: [{ artifactId: 1, parts: [] }] }, "ext.agjson.ignored"],
  ])("§0.2 Records in an event: %s", (_, event, want) => {
    expect((ingestAgEvents([{ seq: 0, ...event }] as JsonValue[])[0] as AgEvent).type).toBe(want);
  });
});

describe("how an input stands", () => {
  const rec = (m: Obj): Obj[] => [{ inputId: "i", reportNumber: 0, threadId: "h", ...m }];
  const turn = (m: Obj = {}): Obj => ({ turnId: "t", threadId: "h", ...m });
  it.each<[string, Obj[] | undefined, Obj[], string]>([
    ["no record", undefined, [], "unknown"],
    ["an open turn of it", rec({ turnIds: ["t"], running: [], asks: [] }), [turn()], "working"],
    ["an open turn that names it", undefined, [turn({ inputIds: ["i"] })], "working"],
    ["work runs", rec({ running: [{ id: "w" }], asks: [] }), [], "working"],
    ["an open ask", rec({ running: [], asks: [{ askId: "a" }] }), [], "waiting"],
    ["an open ask, running not told", rec({ asks: [{ askId: "a" }] }), [], "waiting"],
    ["running not told", rec({ asks: [], turnIds: ["t"] }), [turn({ outcome: { type: "success" } })], "unknown"],
    ["asks not told", rec({ running: [], turnIds: ["t"] }), [turn({ outcome: { type: "success" } })], "unknown"],
    ["ended", rec({ running: [], asks: [], turnIds: ["t"] }), [turn({ outcome: { type: "success" } })], "ended"],
    ["ended without a turn", rec({ running: [], asks: [], turnIds: [] }), [], "ended"],
    ["turns not told", rec({ running: [], asks: [] }), [], "unknown"],
    ["a turn that this fold doesn't hold", rec({ running: [], asks: [], turnIds: ["gone"] }), [], "ended"],
  ])("§4 Reading an input's standing: %s", (_, inputs, turns, want) => {
    expect(inputStanding({ turns, inputs } as unknown as AgReduceResult, "i").standing).toBe(want);
  });
});
