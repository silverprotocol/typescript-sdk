/**
 * Runs the reload example of core's README, as printed. Over the recordings one event is
 * lost on the way to a client, or a client joins in the middle, and in the end it has to
 * hold what the server holds. Each rule of the text has a control that breaks it.
 */
import { readdirSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { type AgEvent, type AgReduceResult, ingestAgEvent, ingestAgEvents, type JsonValue, omittedFrom, Reducer } from "@silverprotocol/core";

type Conversation = { live(event: AgEvent): void; connect(send: (event: AgEvent) => void): { reload(): boolean; close(): void } };
type Create = () => Conversation;
const readme = readFileSync(new URL("../../core/README.md", import.meta.url), "utf8");
const printed = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1] ?? "").filter((code) => code.includes("function createConversation"));
/** The example. With `from` and `to` a wrong version of it, for a control. */
function example(from = "", to = ""): Create {
  expect(printed).toHaveLength(1);
  if (from !== "") expect(printed[0]!.split(from)).toHaveLength(2);
  const code = printed[0]!.replace(from, to).replace(/^import .*$/gm, "");
  return new Function("Reducer", `${stripTypeScriptTypes(code)}\nreturn createConversation;`)(Reducer) as Create;
}
const MESSAGES_ONLY = example("send({ type: \"state.snapshot\"", "if (false) send({ type: \"state.snapshot\"");
const AT_ONCE = example("if (!waits || open.size > 0) return;", "if (!waits) return;");

const CORPUS = join(import.meta.dirname, "..", "corpus");
const RECORDINGS = readdirSync(CORPUS).flatMap((d) => readdirSync(join(CORPUS, d)).filter((f) => f.endsWith(".agjson.json")).map((f): [string, AgEvent[]] => {
  const golden = JSON.parse(readFileSync(join(CORPUS, d, f), "utf8")) as { events?: [] } | [];
  return [`${d}/${f}`, ingestAgEvents(Array.isArray(golden) ? golden : (golden.events ?? []))];
}));

interface Case {
  /** The number, among all that is sent to the client, of what does not arrive. */
  loses?: number | ((event: AgEvent) => boolean);
  /** The client connects after this many events. */
  joinsAt?: number;
  /** The next messages snapshot after that loss is lost as well. */
  losesReload?: boolean;
  /** The client follows the text's rules for a lost snapshot. */
  asksAgain?: boolean;
  /** The client connects anew at the end. */
  comesBack?: boolean;
}
/** A run with one client, and what the two sides hold at the end. */
function run(create: Create, events: AgEvent[], o: Case): { same: boolean; waits: boolean; asked: number; lost: number } {
  const [conversation, server] = [create(), new Reducer()];
  let client = new Reducer();
  let [asked, sent, lost, asking, before] = [0, 0, 0, false, ""];
  const send = (event: AgEvent): void => {
    const number = sent++;
    if (typeof o.loses === "function" ? lost === 0 && o.loses(event) : number === o.loses) { lost++; return; }
    if (o.losesReload && lost === 1 && event.type === "messages.snapshot") { lost++; return; }
    client.push(JSON.parse(JSON.stringify(event)) as AgEvent);
    if (o.asksAgain && event.type !== "messages.snapshot" && (before === "" || event.type === "state.snapshot") && before !== "messages.snapshot") asking = true;
    before = event.type;
  };
  let connection: ReturnType<Conversation["connect"]> | undefined;
  const joinsAt = o.joinsAt ?? 0;
  if (joinsAt === 0) connection = conversation.connect(send);
  let parked = false;
  events.forEach((event, index) => {
    server.push(event);
    conversation.live(event);
    if (index + 1 === joinsAt) connection = conversation.connect(send);
    if (connection === undefined) return;
    if ((client.needsResync && (!parked || o.asksAgain)) || asking) { asked++; asking = false; parked = true; connection.reload(); }
    if (!client.needsResync) parked = false;
  });
  if (asking) { asked++; connection?.reload(); }
  if (o.comesBack) { connection?.close(); conversation.connect(send); }
  // No shared state and an empty one are the same to an app.
  const held = ({ memory, state = {}, ...rest }: AgReduceResult): unknown => JSON.parse(JSON.stringify({ ...rest, state, memory: memory.filter((m) => m.scope === "thread") }));
  return { same: isDeepStrictEqual(held(server.result()), held(client.result())), waits: client.needsResync, asked, lost };
}
/** Up to `most` of the numbers from 1 to `end`, evenly spread. */
const spread = (end: number, most = 12): number[] => [...new Set(Array.from({ length: most }, (_, i) => 1 + Math.floor((i * end) / most)))].filter((n) => n <= end);
/** A loss shows when another event of the same run follows. */
const shows = (events: AgEvent[], index: number): boolean => (events[index + 1]?.seq ?? 0) > 0;

type Count = { runs: number; wrong: number; asked: number };
function count(create: Create, cases: (events: AgEvent[]) => Case[]): Count {
  const out: Count = { runs: 0, wrong: 0, asked: 0 };
  for (const [, events] of RECORDINGS) for (const o of cases(events)) {
    const r = run(create, events, o);
    out.runs++;
    out.asked += r.asked;
    if (!r.same || r.waits) out.wrong++;
  }
  return out;
}
// The first things that a client gets are two empty snapshots, so event `i` has the number `i + 2`.
const oneLost = (events: AgEvent[]): Case[] => spread(events.length - 1).filter((i) => shows(events, i)).map((i) => ({ loses: i + 2 }));
const joins = (events: AgEvent[]): Case[] => spread(events.length - 1).map((joinsAt) => ({ joinsAt }));

describe("core's README: a client that has lost events", () => {
  it("holds what the server holds after one reload, wherever an event was lost", () => {
    const { runs, wrong, asked } = count(example(), oneLost);
    expect(runs).toBeGreaterThan(500);
    expect({ wrong, asked }).toEqual({ wrong: 0, asked: runs });
  });

  it("holds it when it joins in the middle of a run, without asking", () => {
    const { runs, ...seen } = count(example(), joins);
    expect(runs).toBeGreaterThan(500);
    expect(seen).toEqual({ wrong: 0, asked: 0 });
  });

  it("holds it after coming back when the last event was lost, which it cannot notice", () => {
    const last = (comesBack: boolean) => (events: AgEvent[]): Case[] => [{ loses: events.length + 1, comesBack }];
    expect(count(example(), last(false)).wrong).toBeGreaterThan(0);
    expect(count(example(), last(true)).wrong).toBe(0);
  });

  it("holds it when a snapshot is lost and the client asks again, and otherwise not", () => {
    const first = (asksAgain: boolean) => (events: AgEvent[]): Case[] => joins(events).map((o) => ({ ...o, loses: (e) => e.type === "messages.snapshot", asksAgain }));
    // Another event has to follow the lost snapshot: the test's client has no clock.
    const second = (asksAgain: boolean) => (events: AgEvent[]): Case[] => oneLost(events).filter((o) => (o.loses as number) < events.map((e) => e.type).lastIndexOf("message.start")).map((o) => ({ ...o, losesReload: true, asksAgain }));
    for (const lost of [first, second]) {
      expect(count(example(), lost(false)).wrong).toBeGreaterThan(0);
      expect(count(example(), lost(true)).wrong).toBe(0);
    }
  });

  it("control: with the messages alone the shared state stays old", () => {
    expect(count(MESSAGES_ONLY, oneLost).wrong).toBeGreaterThan(0);
  });
  it("control: a snapshot in the middle of a message loses the rest of it", () => {
    expect(count(AT_ONCE, oneLost).wrong).toBeGreaterThan(0);
    expect(count(AT_ONCE, joins).wrong).toBeGreaterThan(0);
  });
  it("control: when a snapshot takes no number of its own the client has to ask again", () => {
    const { runs, asked } = count(example('type: "state.snapshot", seq: next++', 'type: "state.snapshot", seq: next'), (events) => (events.some((e) => e.type.startsWith("state.")) ? [] : oneLost(events)));
    expect(asked).toBeGreaterThan(runs);
  });
});

describe("a conversation that the server clears", () => {
  const ONE_OF_EACH: AgEvent[] = ingestAgEvents([
    { type: "turn.start", seq: 0, turnId: "t", threadId: "th" },
    { type: "message.start", seq: 1, id: "m", role: "assistant", turnId: "t" },
    { type: "message.end", seq: 2, id: "m" },
    { type: "state.snapshot", seq: 3, snapshot: { secret: "kept" } },
    { type: "turn.done", seq: 4, turnId: "t", outcome: { type: "success" } },
    { type: "tool.late.result", seq: 5, threadId: "th", toolCallId: "c", status: "completed", content: [{ type: "text", text: "kept" }] },
    { type: "input.update", seq: 6, threadId: "th", inputs: [{ inputId: "kept", reportNumber: 1, running: [], asks: [], turnIds: ["t"] }] },
  ]);
  /** What a client still holds after the server has built its record anew, empty, and sent its snapshots. */
  const after = (create: Create): string => {
    const client = new Reducer();
    for (const event of ONE_OF_EACH) client.push(event);
    const before = client.result();
    expect([before.state, before.lateResults?.length, before.inputs?.length]).toEqual([{ secret: "kept" }, 1, 1]);
    create().connect((event) => client.push(event));
    expect(client.needsResync).toBe(false);
    return JSON.stringify(client.result());
  };
  it("leaves nothing of it at a client", () => {
    expect(after(example())).not.toContain("kept");
  });
  it("control: without the empty lists, and without the empty state, something stays", () => {
    expect(after(example("...none, ...rest", "...rest"))).toContain('"inputId":"kept"');
    expect(after(MESSAGES_ONLY)).toContain('"secret":"kept"');
  });
});

describe("a snapshot with a block that the client's version does not know", () => {
  /** A client that asks whenever it is stopped, until it hears that it is no use. */
  function stopped(create: Create, block: object, version: "earlier" | "this" = "earlier"): { given: number; refused: number; waits: boolean } {
    const events = Array.from({ length: 30 }, (_, i) => ({ type: "message.metadata", seq: i + 3, messageId: "m", metadata: { i } }));
    const all = [{ type: "turn.start", seq: 0, turnId: "u", threadId: "t" }, { type: "message.start", seq: 1, id: "m", role: "assistant", turnId: "u" }, { type: "content.block", seq: 2, messageId: "m", block }, { type: "message.end", seq: 3, id: "m" }, ...events.map((e) => ({ ...e, seq: e.seq + 1 }))] as unknown as AgEvent[];
    const client = new Reducer();
    const conversation = create();
    let [given, refused, sent] = [0, 0, 0];
    const connection = conversation.connect((event) => {
      if (sent++ === 5) return; // one is lost
      const read = ingestAgEvent(JSON.parse(JSON.stringify(event)) as JsonValue);
      // An earlier version ignores an event whole when it can't read all of it.
      if (read !== undefined) client.push(version === "earlier" && omittedFrom(read).length > 0 ? ({ type: "ext.agjson.ignored", seq: read.seq } as AgEvent) : read);
    });
    for (const event of all) {
      conversation.live(event);
      if (!client.needsResync || refused > 0) continue;
      if (connection.reload()) given++;
      else refused++;
    }
    return { given, refused, waits: client.needsResync };
  }
  it("a client of this version leaves the block out and goes on", () => {
    expect(stopped(example(), { type: "future", x: 1 }, "this")).toMatchObject({ refused: 0, waits: false });
  });
  it("keeps a client of an earlier version stopped, and the server stops sending it", () => {
    expect(stopped(example(), { type: "future", x: 1 })).toEqual({ given: 5, refused: 1, waits: true });
  });
  it("control: with a block it knows, it goes on; without the limit there is no end", () => {
    expect(stopped(example(), { type: "text", text: "x" })).toMatchObject({ refused: 0, waits: false });
    expect(stopped(example("if (!waits && ++reloads > 5) return false;", ""), { type: "future", x: 1 }).given).toBeGreaterThan(20);
  });
});

describe("a message that never ends does not keep a client waiting", () => {
  const stream = (...events: { [k: string]: unknown }[]): AgEvent[] => events.map((e, seq) => ({ turnId: "u", threadId: "t", ...e, seq }) as unknown as AgEvent);
  const text = (id: string, message: string, more: object = {}): { [k: string]: unknown }[] => [{ type: "message.start", id: message, role: "assistant", ...more }, { type: "text.start", id, ...more }, { type: "text.delta", id, delta: "x", ...more }];
  const next = [...text("b2", "m2"), { type: "text.end", id: "b2" }, { type: "message.end", id: "m2" }];
  const done = { type: "turn.done", outcome: { type: "success" }, finishReason: "stop", usage: { cumulative: false, inputTokens: 1, outputTokens: 1 } };
  const ENDS: { [name: string]: AgEvent[] } = {
    "it is removed": stream({ type: "turn.start" }, ...text("b", "m"), { type: "message.remove", id: "m" }, ...next),
    "all of its turn are removed": stream({ type: "turn.start" }, ...text("b", "m"), { type: "message.remove", id: "*" }, ...next),
    "its turn is done": stream({ type: "turn.start" }, ...text("b", "m"), done),
    "its turn fails": stream({ type: "turn.start" }, ...text("b", "m"), { type: "turn.error", message: "x" }),
    "its turn fails, and the event does not name it": stream({ type: "turn.start" }, ...text("b", "m"), { type: "turn.error", turnId: undefined, message: "x" }),
    "its turn is stopped": stream({ type: "turn.start" }, ...text("b", "m"), { type: "turn.abort", reason: "cancelled" }),
  };
  it.each(Object.entries(ENDS))("%s", (_, events) => {
    for (let joinsAt = 1; joinsAt <= events.length; joinsAt++) expect(run(example(), events, { joinsAt }), `${joinsAt}`).toMatchObject({ same: true, waits: false });
  });

  it("the end of a turn inside another does not end the outer message", () => {
    const inner = { turnId: "v", parentTurnId: "u" };
    const events = stream({ type: "turn.start" }, ...text("b", "m"), { type: "subagent.start", ...inner }, { type: "turn.start", ...inner }, ...text("c", "n", inner), { type: "message.end", id: "n", ...inner }, { ...done, ...inner }, { type: "subagent.done", ...inner }, { type: "text.delta", id: "b", delta: "y" }, { type: "text.end", id: "b" }, { type: "message.end", id: "m" }, done);
    const at = Array.from({ length: events.length }, (_, i) => i + 1);
    expect(at.filter((joinsAt) => !run(example(), events, { joinsAt }).same)).toEqual([]);
    expect(at.filter((joinsAt) => !run(example("if (!e.turnId || turnId === e.turnId) open.delete(what);", "open.delete(what);"), events, { joinsAt }).same)).not.toEqual([]);
  });
});
