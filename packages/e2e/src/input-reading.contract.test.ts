// Contract cases for what a reader makes of the input side: the reports on inputs, late results, the ids on a turn, and
// how an input stands. Where a rule can be broken, a reader with that one fault has to give another result.
import { type AgEvent, AgEvent as Schema, HOST_ERROR, ingestAgEvents, inputStanding, type JsonValue, Reducer } from "@silverprotocol/core";
import * as older from "@silverprotocol/core-draft8";
import * as newerOfThem from "@silverprotocol/core-draft8-newest";
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { createPiNormalizer } from "@silverprotocol/pi";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Raw = Record<string, unknown>;
type Fold = (events: Raw[]) => { needsResync: boolean; result: Raw };

const fold: Fold = (events) => {
  const reader = new Reducer();
  for (const event of ingestAgEvents(structuredClone(events) as unknown as JsonValue[])) reader.push(event);
  return { needsResync: reader.needsResync, result: JSON.parse(JSON.stringify(reader.result())) as Raw };
};
const inputs = (events: Raw[], by: Fold = fold) => by(events).result["inputs"] as Raw[] | undefined;
const turn = (id: string, more: Raw = {}): Raw => ({ type: "turn.start", seq: 0, turnId: id, threadId: "t", ...more });
const done = (id: string, seq: number, more: Raw = {}): Raw => ({ type: "turn.done", seq, turnId: id, finishReason: "stop", outcome: { type: "success" }, ...more });
/** A report as a run of its own, so that any order of two of them is a stream that a reader can get. */
const report = (...entries: Raw[]): Raw => ({ type: "input.update", seq: 0, threadId: "t", inputs: entries });

const CORPUS = new URL("../corpus/", import.meta.url);
const goldens: [string, Raw[]][] = readdirSync(CORPUS).flatMap((name) => ["claude", "openai", "adk", "vercel", "pi"].flatMap((framework): [string, Raw[]][] => {
  const file = new URL(`${name}/${framework}.agjson.json`, CORPUS);
  return existsSync(file) ? [[`${name}/${framework}`, JSON.parse(readFileSync(file, "utf8")) as Raw[]]] : [];
}));
const last = (events: Raw[]): number => Math.max(...events.map((event) => Number(event["seq"])));

describe("the reports on an input", () => {
  /** A reader of the reports alone, small enough to break one rule of it at a time. */
  type Fault = "the later one counts" | "an equal number replaces" | "it merges the lists" | "it keeps every report" | "a snapshot replaces all" | "a snapshot drops nothing" | "records are members of an object" | "it always gives a list";
  const small = (fault?: Fault): Fold => (events) => {
    const held = new Map<string, Raw>();
    const all: Raw[] = [];
    for (const event of events) {
      if (event["type"] === "input.update") {
        for (const one of event["inputs"] as Raw[]) {
          const id = String(one["inputId"]);
          const before = held.get(id);
          const [now, then] = [Number(one["reportNumber"]), Number(before?.["reportNumber"])];
          const counts = before === undefined || now > then || fault === "the later one counts" || (fault === "an equal number replaces" && now === then);
          if (fault === "records are members of an object" && id === "__proto__") continue;
          if (counts) held.set(id, { ...(fault === "it merges the lists" ? before : {}), ...one, threadId: event["threadId"] });
          if (counts) all.push({ ...one, threadId: event["threadId"] });
        }
      }
      if (event["type"] === "messages.snapshot" && event["inputs"] !== undefined) {
        const before = new Map(held);
        if (fault !== "a snapshot drops nothing") held.clear();
        for (const one of event["inputs"] as Raw[]) {
          const old = before.get(String(one["inputId"]));
          const keeps = old !== undefined && Number(old["reportNumber"]) > Number(one["reportNumber"]) && fault !== "a snapshot replaces all";
          held.set(String(one["inputId"]), keeps ? old : one);
        }
      }
    }
    const list = fault === "it keeps every report" ? all : [...held.values()];
    return { needsResync: false, result: list.length > 0 || fault === "it always gives a list" ? { inputs: list } : {} };
  };
  const one = { inputId: "a", reportNumber: 1, turnIds: ["t1"], running: [{ id: "w1" }], asks: [] };
  const two = { inputId: "a", reportNumber: 2, turnIds: ["t1", "t2"], asks: [{ askId: "q" }] };
  const other = { inputId: "b", reportNumber: 1, turnIds: [] };
  const at = (entry: Raw): Raw => ({ ...entry, threadId: "t" });
  const snapshot = (...entries: Raw[]): Raw => ({ type: "messages.snapshot", seq: 0, threadId: "t", messages: [], inputs: entries.map(at) });
  const cases: [string, Raw[], Raw[] | undefined, Fault][] = [
    ["the greater number counts, whichever comes last", [report(two), report(one)], [at(two)], "the later one counts"],
    ["the same in the other order, and a list that the newer one leaves out is gone", [report(one), report(two)], [at(two)], "it merges the lists"],
    ["whether a message was read is what the newest report says, and gone where that one does not say it", [report({ ...one, read: false }), report(two)], [at(two)], "it merges the lists"],
    ["an equal number changes nothing", [report(one), report({ ...two, reportNumber: 1 })], [at(one)], "an equal number replaces"],
    ["the same report twice is one record", [report(one), report(one), report(two)], [at(two)], "it keeps every report"],
    ["a snapshot does not bring an older report back", [report(two), snapshot(one)], [at(two)], "a snapshot replaces all"],
    ["a snapshot drops a record that it does not name", [report(two, other), snapshot(two)], [at(two)], "a snapshot drops nothing"],
    ["an empty list in a snapshot drops them all", [report(two), snapshot()], undefined, "a snapshot drops nothing"],
    ["a snapshot without the list leaves them", [report(two), { type: "messages.snapshot", seq: 0, threadId: "t", messages: [] }], [at(two)], "it always gives a list"],
    ["an id that is the name of a member of every object gets a record", [report({ ...one, inputId: "__proto__" })], [at({ ...one, inputId: "__proto__" })], "records are members of an object"],
  ];
  it.each(cases)("%s", (_, events, wanted, fault) => {
    expect([fold(events).needsResync, inputs(events)]).toEqual([false, wanted]);
    expect(inputs(events, small())).toEqual(wanted);
    // Every reader but the one with this fault agrees, or the case says nothing about the fault.
    if (fault !== "it always gives a list") expect(inputs(events, small(fault))).not.toEqual(wanted);
  });

  it("a report needs no turn, moves no message and no turn, and a turn id on it means nothing", () => {
    const stream = [turn("t1", { inputIds: ["b"] }), done("t1", 1)];
    const with2 = [...stream, report({ ...two, turnIds: ["t1"] })];
    const got = fold(with2);
    expect([got.needsResync, got.result["turns"], got.result["messages"]]).toEqual([false, fold(stream).result["turns"], fold(stream).result["messages"]]);
    expect(fold([{ ...report(two), turnId: "zz" }])).toEqual(fold([report(two)]));
    expect(fold([report(two)]).result).toMatchObject({ turns: [], messages: [] });
  });

  // The recordings in which work in the background ends after its turn.
  const LATE = ["background-command-fails-haiku55/claude"];
  it("a report without a fold for it: no recording has the member, and none changes by it", () => {
    expect(goldens.length).toBeGreaterThan(100);
    for (const [name, events] of goldens) {
      const { result } = fold(events);
      expect([name, "inputs" in result, "lateResults" in result]).toEqual([name, false, LATE.includes(name)]);
    }
    expect("inputs" in small("it always gives a list")([]).result).toBe(true);
  });

  it("a report after the last event of a recording folds, and so does a host's event after it; one between two events asks for a reload", () => {
    for (const [name, events] of goldens) {
      const next = last(events) + 1;
      const own = [{ ...turn("host-1"), seq: next + 1 }, { ...done("host-1", next + 2) }];
      const before = fold([...events, ...own.map((event) => ({ ...event, seq: Number(event["seq"]) - 1 }))]);
      const after = fold([...events, { ...report(two), seq: next }, ...own]);
      expect([name, after.needsResync, after.result["messages"], after.result["turns"]]).toEqual([name, false, before.result["messages"], before.result["turns"]]);
      expect(fold([...events, { ...report(two), seq: next + 1 }]).needsResync).toBe(true);
      const middle = Math.floor(events.length / 2);
      if (middle > 1) expect([name, fold([...events.slice(0, middle), report(two), ...events.slice(middle)]).needsResync]).toEqual([name, true]);
    }
  });
});

describe("a result that comes late", () => {
  // The recording has such an event of its own; without it, each case below sees what its own event does.
  const card = (goldens.find(([name]) => name === "background-command-fails-haiku55/claude")?.[1] ?? []).filter((event) => event["type"] !== "tool.late.result").map((event, seq): Raw => ({ ...event, seq }));
  const call = card.find((event) => event["type"] === "tool.done") ?? {};
  const late = (more: Raw = {}): Raw => ({ type: "tool.late.result", seq: 0, threadId: "t", toolCallId: call["toolCallId"], resultMessageId: call["messageId"], status: "failed", ...more });
  const read = (events: Raw[]) => {
    const { needsResync, result } = fold([...card, ...events]);
    return { needsResync, late: ((result["lateResults"] ?? []) as Raw[]).map((entry) => entry["status"]), messages: result["messages"], turns: result["turns"] };
  };
  const plain = read([]);
  it("changes no message and no turn, and is kept by its call and its result", () => {
    expect(call["toolCallId"]).toBeDefined();
    expect(read([late()])).toEqual({ ...plain, late: ["failed"] });
    expect(read([late(), late({ status: "stopped" })])).toEqual({ ...plain, late: ["stopped"] });
    expect(read([late(), late({ resultMessageId: "another" })])).toEqual({ ...plain, late: ["failed", "failed"] });
  });
  it("finds a reader that takes it for the call's result", () => {
    const { type: _, status: __, resultMessageId: messageId, ...rest } = late();
    const taken = read([{ ...rest, type: "tool.done", messageId, turnId: call["turnId"], outcome: "error", isError: true, content: [] }]);
    expect(taken).not.toEqual({ ...plain, late: ["failed"] });
    expect(taken.needsResync).toBe(true);
  });
  it("leaves a helper's turn that was cut off as it is", () => {
    const helper = [turn("t1"), { type: "subagent.start", seq: 1, turnId: "t1", subagentTurnId: "n1", parentToolCallId: "c1", agentId: "h" }, turn("n1", { seq: 2, parentTurnId: "t1" }), { type: "turn.abort", seq: 3, turnId: "n1", reason: "stream-truncated" }, done("t1", 4)];
    const before = fold(helper);
    const after = fold([...helper, late({ toolCallId: "c1", resultMessageId: undefined, status: "completed" })]);
    expect([before.needsResync, after.needsResync]).toEqual([false, false]);
    expect(after.result["turns"]).toEqual(before.result["turns"]);
    expect((after.result["lateResults"] as Raw[]).length).toBe(1);
  });
});

describe("how an input stands", () => {
  type Standing = (result: Raw, inputId: string) => string;
  const real: Standing = (result, inputId) => inputStanding(result as never, inputId).standing;
  const record = (more: Raw): Raw => ({ turns: [], inputs: [{ inputId: "i", threadId: "t", reportNumber: 1, ...more }] });
  const open = { turnId: "t1", threadId: "t", inputIds: ["i"] };
  const paused = { ...open, outcome: { type: "paused", asks: [{ askId: "q", kind: "approval" }] } };
  const cases: [string, Raw, string][] = [
    ["an open question counts also where nobody said what runs", record({ asks: [{ askId: "q" }] }), "waiting"],
    ["what nobody said is not known, also with an empty list of questions and of turns", record({ asks: [], turnIds: [] }), "unknown"],
    ["both lists there and empty: it has ended, also without a turn", record({ asks: [], running: [], turnIds: [] }), "ended"],
    ["work that runs counts before anything else", record({ asks: [{ askId: "q" }], running: [{ id: "w" }] }), "working"],
    ["a turn that is open: it is worked on, whatever a report says", { ...record({ asks: [], running: [] }), turns: [open] }, "working"],
    ["a closed turn and no report: not known", { turns: [paused] }, "unknown"],
    ["a paused turn, and a later report without the question: it waits no longer", { ...record({ asks: [], running: [], turnIds: ["t1"] }), turns: [paused] }, "ended"],
    ["no turn and no report: not known", { turns: [] }, "unknown"],
    ["a report on another input says nothing", { turns: [], inputs: [{ inputId: "j", threadId: "t", reportNumber: 1, asks: [], running: [] }] }, "unknown"],
  ];
  const got = (by: Standing) => cases.map(([name, result, wanted]) => [name, by(result, "i") === wanted]);
  const wrong = (by: Standing) => got(by).filter(([, right]) => !right);
  it("follows the order: worked on, waiting, not known, ended", () => expect(wrong(real)).toEqual([]));
  const filled = (list: "asks" | "running" | "both"): Standing => (result, inputId) => {
    const records = ((result["inputs"] ?? []) as Raw[]).map((one) => ({ ...(list === "running" ? {} : { asks: [] }), ...(list === "asks" ? {} : { running: [] }), ...one }));
    return real({ ...result, inputs: records }, inputId);
  };
  it.each<[string, Standing]>([
    ["asks what is not known before what waits", (result, id) => { const one = ((result["inputs"] ?? []) as Raw[]).find((each) => each["inputId"] === id); return one?.["running"] === undefined && real(result, id) === "waiting" ? "unknown" : real(result, id); }],
    ["takes a missing list for an empty one", filled("both")],
    ["takes a missing record for empty lists", (result, id) => (((result["inputs"] ?? []) as Raw[]).some((one) => one["inputId"] === id) ? real(result, id) : "ended")],
    ["takes an empty list of turns for a missing one", (result, id) => { const one = ((result["inputs"] ?? []) as Raw[]).find((each) => each["inputId"] === id); return (one?.["turnIds"] as unknown[] | undefined)?.length === 0 ? "unknown" : real(result, id); }],
    ["asks for the question of a paused turn", (result, id) => ((result["turns"] as Raw[]).some((one) => (one["outcome"] as Raw | undefined)?.["type"] === "paused") ? "waiting" : real(result, id))],
    ["looks at the reports only", (result, id) => real({ ...result, turns: [] }, id)],
  ])("finds a reader that %s", (_, by) => expect(wrong(by)).not.toEqual([]));

  it("a reader that does not know the reports reads 'not known', and asks for no reload", () => {
    const stream = [turn("t1", { inputIds: ["i"] }), done("t1", 1, { finishReason: "paused", outcome: { type: "paused", asks: [{ askId: "q", kind: "approval" }] } }), report({ inputId: "i", reportNumber: 1, asks: [], running: [] })];
    expect(real(fold(stream).result, "i")).toBe("ended");
    const unread = stream.map((event) => (event["type"] === "input.update" ? { type: "input.updated-otherwise", seq: event["seq"] } : event));
    expect([fold(unread).needsResync, real(fold(unread).result, "i")]).toEqual([false, "unknown"]);
  });

  it("one question that two paused turns name is one question, and the later turn's", () => {
    const pause = (id: string, asks: string[]) => [turn(id), done(id, 1, { finishReason: "paused", outcome: { type: "paused", asks: asks.map((askId) => ({ askId, kind: "approval" })) } })];
    const { needsResync, result } = fold([...pause("t1", ["p", "q"]), ...pause("t2", ["q"])]);
    const named = (result["turns"] as Raw[]).flatMap((one) => ((one["outcome"] as Raw)["asks"] as Raw[]).map((ask) => [ask["askId"], one["turnId"]]));
    expect(needsResync).toBe(false);
    // What a reader has to make of it. One that lists every pause's questions shows q twice.
    expect(Object.fromEntries(named)).toEqual({ p: "t1", q: "t2" });
    expect(named.length).toBe(3);
  });
});

describe("the ids of inputs on a turn", () => {
  const ids = (events: Raw[]) => (fold(events).result["turns"] as Raw[]).map((one) => one["inputIds"]);
  const twice = (first: Raw, second: Raw): Raw[] => [turn("t1", first), turn("t1", { seq: 1, ...second })];
  const cases: [string, Raw[], unknown][] = [
    ["the first list stays", twice({ inputIds: ["a"] }, { inputIds: ["b"] }), ["a"]],
    ["a later one is taken where there was none", twice({}, { inputIds: ["b"] }), ["b"]],
    ["an empty list is a list", twice({ inputIds: [] }, { inputIds: ["b"] }), []],
  ];
  it.each(cases)("%s", (_, events, wanted) => expect([fold(events).needsResync, ids(events)]).toEqual([false, [wanted]]));
  type Take = (held: string[] | undefined, now: string[] | undefined) => string[] | undefined;
  const wrong = (take: Take) => cases.filter(([, events, wanted]) => JSON.stringify(events.map((event) => event["inputIds"] as string[] | undefined).reduce(take, undefined)) !== JSON.stringify(wanted)).map(([name]) => name);
  it.each<[string, Take]>([
    ["adds them up", (held, now) => (held === undefined && now === undefined ? undefined : [...(held ?? []), ...(now ?? [])])],
    ["takes the last list", (held, now) => now ?? held],
    ["takes an empty list for none", (held, now) => (held === undefined || held.length === 0 ? now : held)],
  ])("finds a reader that %s", (_, take) => expect(wrong(take)).not.toEqual([]));

  it("a client on the older schema reads such a turn and drops the member, and nothing else", () => {
    for (const core of [older, newerOfThem]) {
      for (const [name, events] of goldens.slice(0, 40)) {
        const marked = events.map((event) => (event["type"] === "turn.start" && event["parentTurnId"] === undefined ? { ...event, inputIds: ["X"] } : event));
        const read = (list: Raw[]) => {
          const reader = new core.Reducer();
          for (const event of core.ingestAgEvents(list as never)) reader.push(event as never);
          return JSON.stringify([reader.needsResync, reader.result()]);
        };
        expect([name, read(marked)]).toEqual([name, read(events)]);
      }
    }
  });
});

describe("an older client", () => {
  it("passes over the reports and the late results, keeps their place, and folds the rest as before", () => {
    const news = [report({ inputId: "a", reportNumber: 1, asks: [] }), { type: "tool.late.result", seq: 0, threadId: "t", toolCallId: "c", status: "failed" }];
    for (const core of [older, newerOfThem]) {
      const read = (list: Raw[]) => {
        const reader = new core.Reducer();
        for (const event of core.ingestAgEvents(list as never)) reader.push(event as never);
        return { needsResync: reader.needsResync, result: JSON.parse(JSON.stringify(reader.result())) as Raw };
      };
      for (const event of news) {
        const middle = [turn("t1"), { ...event, seq: 1 }, { type: "message.start", seq: 2, id: "m", turnId: "t1", threadId: "t", role: "assistant" }, { type: "message.end", seq: 3, id: "m" }, done("t1", 4)];
        const without = middle.filter((_, index) => index !== 1);
        expect(read(middle)).toEqual(read(without.map((one, seq) => ({ ...one, seq }))));
        expect(read(without).needsResync).toBe(true);
      }
    }
  });
});

describe("a receipt that gets into a stream", () => {
  const golden = goldens[0]?.[1] ?? [];
  const take = (first: Raw) => {
    const refused: unknown[] = [];
    const events = ingestAgEvents([first, ...golden] as unknown as JsonValue[], { onReject: (one: unknown) => refused.push(one) } as never);
    return { events, refused: refused.length };
  };
  it("is no event: it is reported once and takes no place", () => {
    const got = take({ inputId: "x", status: "accepted" });
    expect([got.refused, got.events]).toEqual([1, ingestAgEvents(golden as unknown as JsonValue[])]);
  });
  it("finds a receipt that looks like an event", () => {
    expect(take({ type: "receipt", seq: 0, inputId: "x", status: "accepted" }).events).not.toEqual(ingestAgEvents(golden as unknown as JsonValue[]));
  });
});

describe("what the recordings show", () => {
  const users = (events: Raw[]) => events.filter((event) => event["type"] === "message.start" && event["role"] === "user").length;
  const LIVE = ["live-bargein-gemini38live/adk", "live-bargein2-gemini38live/adk", "live-voice-tools-gemini38live/adk"];
  it("no stream opens a message for a person's words, but in a live session", () => {
    for (const [name, events] of goldens) if (!LIVE.includes(name)) expect([name, users(events)]).toEqual([name, 0]);
    expect(users([...(goldens[0]?.[1] ?? []), { type: "message.start", role: "user" }])).toBe(1);
  });

  /** Final results of one call. A second one asks for a reload. */
  const finals = (events: Raw[]) => {
    const count = new Map<string, number>();
    for (const event of events) if (event["type"] === "tool.done" && event["more"] !== true) count.set(String(event["toolCallId"]), (count.get(String(event["toolCallId"])) ?? 0) + 1);
    return [...count.values()].filter((times) => times > 1).length;
  };
  it("no call has two final results in one run", () => {
    for (const [name, events] of goldens) expect([name, finals(events)]).toEqual([name, 0]);
    const result = goldens.flatMap(([, events]) => events).find((event) => event["type"] === "tool.done" && event["more"] !== true) ?? {};
    expect(finals([result, result])).toBe(1);
  });

  const tops = (events: Raw[]) => events.filter((event) => event["type"] === "turn.start" && event["parentTurnId"] === undefined).map((event) => String(event["turnId"]));
  const again = goldens.filter(([, events]) => {
    const [first, second] = tops(events);
    const closed = events.findIndex((event) => event["type"] === "turn.done" && event["turnId"] === first && (event["outcome"] as Raw)["type"] === "success");
    return second !== undefined && closed >= 0;
  });
  it("a turn's end is not the run's: a further turn opens after it, and changes nothing of the first", () => {
    expect(again.length).toBeGreaterThan(5);
    for (const [name, events] of again) {
      const turns = tops(events);
      const close = (id: string) => events.findIndex((event) => /^turn\.(done|error|abort)$/.test(String(event["type"])) && event["turnId"] === id);
      const start = (id: string) => events.findIndex((event) => event["type"] === "turn.start" && event["turnId"] === id);
      for (const [index, id] of turns.entries()) if (index > 0) expect([name, close(turns[index - 1] ?? "") < start(id)]).toEqual([name, true]);
      const first = turns[0] ?? "";
      const at = (list: Raw[]) => (fold(list).result["turns"] as Raw[]).find((one) => one["turnId"] === first);
      expect([name, at(events)]).toEqual([name, at(events.slice(0, close(first) + 1))]);
    }
  });
});

describe("a turn of the host's own for a question that no close names", () => {
  const invoke = (number: number): Raw[] => {
    const natives = JSON.parse(readFileSync(new URL(`../fixtures/openai-hosted/function-partial-resume.invoke${number}.native.json`, import.meta.url), "utf8")) as JsonValue[] | { events: JsonValue[] };
    const normalizer = createOpenaiNormalizer({ invokeId: `i${number}` });
    return JSON.parse(JSON.stringify([...(Array.isArray(natives) ? natives : natives.events).flatMap((one) => normalizer.push(one as never)), ...normalizer.flush()])) as Raw[];
  };
  const [first, second] = [invoke(1), invoke(2)];
  const next = last(second) + 1;
  const open = { askId: "approval_call_2", kind: "approval", toolCallId: "call_2" };
  const own = (id: string, more: Raw = {}): Raw[] => [turn(id, { seq: next }), { type: "hitl.ask", seq: next + 1, turnId: id, ...open }, done(id, next + 2, { finishReason: "paused", outcome: { type: "paused", asks: [open] }, ...more })];
  const read = (extra: Raw[]) => {
    const { needsResync, result } = fold([...first, ...second, ...extra]);
    const turns = result["turns"] as Raw[];
    const input = turns.reduce((sum, one) => sum + Number((one["usage"] as Raw | undefined)?.["inputTokens"] ?? 0), 0);
    const outcome = turns.at(-1)?.["outcome"] as Raw | undefined;
    return { needsResync, waits: outcome?.["type"] === "paused" ? (outcome["asks"] as Raw[]).map((ask) => ask["askId"]) : [], input };
  };
  const before = read([]);
  it("folds, names the open question, and adds no usage", () => expect(read(own("host-1"))).toEqual({ needsResync: false, waits: ["approval_call_2"], input: before.input }));
  it("finds a host that leaves it out, that counts the usage again, or that names a closed turn", () => {
    const wanted = read(own("host-1"));
    expect(before).not.toEqual(wanted);
    expect(read(own("host-1", { usage: { inputTokens: 7, outputTokens: 1 } }))).not.toEqual(wanted);
    const closed = String(second.find((event) => event["type"] === "turn.start")?.["turnId"]);
    expect(read(own(closed)).needsResync).toBe(true);
  });
});

describe("a snapshot that holds a person's message", () => {
  const said = (id: string, role: string) => ({ id, role, content: [{ type: "text", text: id }] });
  const shot = (...messages: Raw[]): Raw => ({ type: "messages.snapshot", seq: 0, threadId: "t", messages });
  const order = (events: Raw[]) => (fold(events).result["messages"] as Raw[]).map((message) => message["id"]);
  const [a, p, b] = [said("a", "assistant"), said("p", "user"), said("b", "assistant")];
  it("shows it where its sender put it, and once", () => {
    expect([order([shot(a, p, b)]), order([shot(a, b, p)]), order([shot(a, p, b), shot(a, b, p)])]).toEqual([["a", "p", "b"], ["a", "b", "p"], ["a", "b", "p"]]);
    const usersLast = (list: string[]) => [...list.filter((id) => id !== "p"), "p"];
    expect(usersLast(["a", "p", "b"])).not.toEqual(["a", "p", "b"]);
  });
});

describe("a run that fails before its first event", () => {
  const packages: [string, (id?: string) => { push(native: never): AgEvent[]; flush(): AgEvent[] }][] = [
    ["claude-agent-sdk", (invokeId) => createClaudeNormalizer(invokeId === undefined ? {} as never : { invokeId })],
    ["google-adk", (invokeId) => createAdkNormalizer(invokeId === undefined ? {} as never : { invokeId })],
    ["openai-agents", (invokeId) => createOpenaiNormalizer(invokeId === undefined ? {} as never : { invokeId })],
    ["pi", (invokeId) => createPiNormalizer(invokeId === undefined ? {} as never : { invokeId })],
    ["vercel-ai", (invokeId) => createVercelNormalizer(invokeId === undefined ? {} as never : { invokeId })],
  ];
  const run = (make: () => { push(native: never): AgEvent[]; flush(): AgEvent[] }): Raw[] => {
    const normalizer = make();
    return JSON.parse(JSON.stringify([...normalizer.push({ type: HOST_ERROR, code: "run_failed", message: "The run failed." } as never), ...normalizer.flush()])) as Raw[];
  };
  const turnOf = (events: Raw[]) => events.filter((event) => event["type"] === "turn.start").map((event) => event["turnId"]);
  it.each(packages)("%s: one turn that opens and closes with the error, under an id that the host's own id fixes", (_, make) => {
    const events = run(() => make("i1"));
    for (const event of events) expect(Schema.safeParse(event).success).toBe(true);
    const id = turnOf(events);
    expect(id.length).toBe(1);
    expect(events.filter((event) => /^turn\.(done|error|abort)$/.test(String(event["type"]))).map((event) => [event["type"], event["turnId"]])).toEqual([["turn.error", id[0]]]);
    expect(events.filter((event) => /^(text|reasoning|tool|content)\./.test(String(event["type"])))).toEqual([]);
    const got = fold(events);
    expect([got.needsResync, (got.result["turns"] as Raw[]).map((one) => (one["outcome"] as Raw)["type"])]).toEqual([false, ["error"]]);
    expect(turnOf(run(() => make("i1")))).toEqual(id);
    expect(turnOf(run(() => make("i2")))).not.toEqual(id);
  });
  it("finds an error whose turn was never opened", () => {
    expect((fold([{ type: "turn.error", seq: 0, turnId: "t1", message: "x" }]).result["turns"] as Raw[]).length).toBe(0);
  });
});
