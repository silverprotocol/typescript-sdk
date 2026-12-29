// Contract cases that hold for every package alike: over all recorded natives, and over the choice of a revision.
import * as adk from "@silverprotocol/google-adk";
import * as claude from "@silverprotocol/claude-agent-sdk";
import { AGJSON_VERSION, ingestAgEvent, Reducer, type AgEvent, type JsonValue } from "@silverprotocol/core";
import * as openai from "@silverprotocol/openai-agents";
import * as pi from "@silverprotocol/pi";
import * as vercel from "@silverprotocol/vercel-ai";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { overPiRecords } from "./pi-record.js";
import { splitHostCompleteMarker } from "./replay.js";

type Raw = Record<string, unknown>;
interface Normalizer {
  push(native: never): AgEvent[];
  flush(): AgEvent[];
}
interface Options {
  invokeId?: string;
  target?: string;
  hostCompletion?: boolean;
}
interface Package {
  readonly name: string;
  readonly make: (options: Options) => Normalizer;
  readonly accepted: readonly string[];
}
const packages: Package[] = [
  { name: "claude", make: (o) => claude.createClaudeNormalizer(o) as Normalizer, accepted: claude.ACCEPTED_REVISIONS },
  { name: "openai", make: (o) => openai.createOpenaiNormalizer(o) as Normalizer, accepted: openai.ACCEPTED_REVISIONS },
  { name: "adk", make: (o) => adk.createAdkNormalizer(o) as Normalizer, accepted: adk.ACCEPTED_REVISIONS },
  { name: "vercel", make: (o) => vercel.createVercelNormalizer(o) as Normalizer, accepted: vercel.ACCEPTED_REVISIONS },
  { name: "pi", make: (o) => overPiRecords(pi.createPiNormalizer(o)) as Normalizer, accepted: pi.ACCEPTED_REVISIONS },
];

interface Recording {
  readonly name: string;
  readonly natives: readonly JsonValue[];
  readonly completed: boolean;
}
const corpus = new URL("../corpus/", import.meta.url);
const recordings = new Map<string, Recording[]>();
const recorded = (one: Package): Recording[] => {
  const known = recordings.get(one.name);
  if (known) return known;
  const list = readdirSync(corpus).sort().flatMap((folder): Recording[] => {
    const file = new URL(`${folder}/${one.name}.native.json`, corpus);
    if (!existsSync(file)) return [];
    const { native, hostCompleted } = splitHostCompleteMarker(JSON.parse(readFileSync(file, "utf8")) as JsonValue[]);
    return [{ name: folder, natives: native, completed: hostCompleted }];
  });
  recordings.set(one.name, list);
  return list;
};
const drive = (one: Package, from: Recording, more: Options = {}): AgEvent[] => {
  const normalizer = one.make({ ...(from.completed ? { hostCompletion: true } : {}), ...more });
  const natives = from.completed ? [...from.natives, { type: "__host_complete__" }] : from.natives;
  return [...natives.flatMap((native) => normalizer.push(native as never)), ...normalizer.flush()];
};
const outputs = new Map<string, { name: string; events: Raw[]; from: Recording }[]>();
/** Every recording of a package, played by the package as it is now. */
const played = (one: Package): { name: string; events: Raw[]; from: Recording }[] => {
  let list = outputs.get(one.name);
  if (!list) outputs.set(one.name, (list = recorded(one).map((from) => ({ name: from.name, from, events: JSON.parse(JSON.stringify(drive(one, from, { invokeId: one.name }))) as Raw[] }))));
  return list;
};
const read = (events: readonly Raw[], reducer = new Reducer()): Reducer => {
  for (const event of events) reducer.push(ingestAgEvent(event as unknown as JsonValue) as AgEvent);
  return reducer;
};
const type = (event: Raw): string => String(event["type"]);
const terminal = (event: Raw): boolean => ["turn.done", "turn.error", "turn.abort"].includes(type(event));
const failed = (event: Raw): string | undefined => (event["outcome"] as Raw | undefined)?.["type"] as string | undefined;

describe("a requested revision", () => {
  const shown = packages.map((one): [string, Package] => [one.name, one]);
  it.each(shown)("%s: a request for the package's own revision changes no byte", (_name, one) => {
    expect(recorded(one).length).toBeGreaterThan(0);
    for (const { name, from, events } of played(one)) expect(JSON.stringify(drive(one, from, { invokeId: one.name, target: AGJSON_VERSION })), name).toBe(JSON.stringify(events));
  });
  it.each(shown)("%s: without an id of the host, two runs differ in nothing but the ids drawn at random", (_name, one) => {
    // The host's and the framework's ids are in the natives; what is drawn at random is in one output only.
    for (const { name, from } of played(one).slice(0, 12)) {
      const given = JSON.stringify(from.natives);
      const plain = (events: readonly AgEvent[], other: string): string => {
        const seen = new Map<string, number>();
        return JSON.stringify(events, (_key, value: unknown) => {
          if (typeof value !== "string" || value.length > 200 || given.includes(JSON.stringify(value).slice(1, -1)) || other.includes(JSON.stringify(value))) return value;
          return `drawn ${seen.get(value) ?? (seen.set(value, seen.size), seen.size - 1)}`;
        });
      };
      const [first, second] = [drive(one, from), drive(one, from, { target: AGJSON_VERSION })];
      expect(plain(first, JSON.stringify(second)), name).toBe(plain(second, JSON.stringify(first)));
    }
  });
  it.each(shown)("%s: refuses what is not on its list, and the error names the list and the request", (_name, one) => {
    const [own] = one.accepted as [string];
    const long = "9".repeat(5000);
    for (const asked of ["1.0.0-rc.0", "2.0.0", ` ${own}`, `${own} `, own.toUpperCase(), "", long].filter((value) => !one.accepted.includes(value))) {
      let error: unknown;
      try {
        one.make({ target: asked });
      } catch (thrown) {
        error = thrown;
      }
      expect(error, asked.slice(0, 20)).toBeInstanceOf(Error);
      const text = (error as Error).message;
      for (const listed of one.accepted) expect(text).toContain(listed);
      expect(text).toContain(JSON.stringify(asked.slice(0, 80)).slice(1, -1));
      expect(text.length).toBeLessThan(1000);
    }
    for (const asked of [1, true, null, [], {}]) expect(() => one.make({ target: asked as never }), String(asked)).toThrow(/not a string/);
    expect(() => one.make({ target: undefined as never })).not.toThrow();
  });
  it.each(shown)("%s: its list holds the revision it implements, and each entry is accepted", (_name, one) => {
    expect(one.accepted).toContain(AGJSON_VERSION);
    for (const listed of one.accepted) expect(() => one.make({ target: listed })).not.toThrow();
  });
  it.each(shown)("%s: its list holds no earlier revision, so no pair of revisions is compared", (_name, one) => {
    expect(one.accepted.filter((listed) => listed !== AGJSON_VERSION)).toEqual([]);
  });
});

describe("over every recording", () => {
  const shown = packages.map((one): [string, Package] => [one.name, one]);
  /** The top-level turns of a stream, in order, each with its start and its end. */
  const turns = (events: readonly Raw[]): { id: string; start: number; ends: number[] }[] => events.flatMap((event, at) =>
    type(event) === "turn.start" ? [{ id: String(event["turnId"]), start: at, ends: events.flatMap((other, where) => (terminal(other) && other["turnId"] === event["turnId"] ? [where] : [])) }] : []);

  it("claude: a turn that the framework opens after a success is a turn of its own, and changes nothing of the first", () => {
    let found = 0;
    for (const { name, events } of played(packages[0] as Package)) {
      const all = turns(events);
      const first = all.find((turn, at) => all[at + 1] !== undefined && failed(events[turn.ends[0] ?? -1] ?? {}) === "success");
      if (!first) continue;
      found++;
      for (const turn of all) expect(turn.ends, name).toHaveLength(1);
      expect(first.ends[0], name).toBeLessThan((all[all.indexOf(first) + 1] as { start: number }).start);
      const record = (reducer: Reducer): unknown => reducer.result().turns?.find((turn) => turn.turnId === first.id);
      const whole = read(events);
      expect(whole.needsResync, name).toBe(false);
      expect(record(whole), name).toEqual(record(read(events.slice(0, (first.ends[0] as number) + 1))));
    }
    expect(found).toBeGreaterThan(0);
  });
  it.each(shown)("%s: a block that names a message names an open one of its turn", (_name, one) => {
    for (const { name, events } of played(one)) {
      const open = new Map<string, string>();
      let last: string | undefined;
      for (const event of events) {
        if (type(event) === "turn.start" || type(event) === "subagent.start") last = String(event["turnId"]);
        if (type(event) === "message.start") open.set(String(event["id"]), String(event["turnId"]));
        if (type(event) === "message.end") open.delete(String(event["id"]));
        if (["text.start", "reasoning.start", "tool.start", "content.block"].includes(type(event)) && event["messageId"] !== undefined) {
          expect([...open.keys()], `${name} at ${String(event["seq"])}`).toContain(event["messageId"]);
          if (event["turnId"] !== undefined) expect(open.get(String(event["messageId"])), name).toBe(event["turnId"]);
        }
      }
      expect(last, name).toBeDefined();
    }
  });
  it.each(shown)("%s: a snapshot at any point between two messages, followed by the rest, gives the same conversation", (_name, one) => {
    let points = 0;
    for (const { name, events } of played(one)) {
      const whole = read(events).result();
      const step = Math.max(1, Math.floor(events.length / 40));
      const open = new Set<unknown>();
      const kept = new Set<unknown>();
      for (const [at, event] of events.entries()) {
        if (type(event) === "message.start") open.add(event["id"]);
        if (type(event) === "message.end") open.delete(event["id"]);
        if (type(event) === "tool.done") event["more"] === true ? kept.add(event["toolCallId"]) : kept.delete(event["toolCallId"]);
        if (open.size > 0 || kept.size > 0 || (at % step !== 0 && !terminal(event)) || events.slice(0, at + 1).some((past) => type(past) === "display.required")) continue;
        points++;
        const past = read(events.slice(0, at + 1)).result();
        const snapshot: Raw[] = [
          ...(past.state === undefined ? [] : [{ type: "state.snapshot", snapshot: past.state }]),
          { type: "messages.snapshot", messages: past.messages, turns: past.turns ?? [], artifacts: past.artifacts ?? [], memory: (past.memory ?? []).filter((record) => record.scope === "thread") },
        ];
        const reader = read([...snapshot, ...events.slice(at + 1)].map((given, seq) => ({ ...given, seq })));
        const now = reader.result();
        const comparable = (result: typeof whole) => ({ messages: result.messages, turns: result.turns ?? [], artifacts: result.artifacts ?? [], memory: (result.memory ?? []).filter((record) => record.scope === "thread"), state: result.state });
        expect(reader.needsResync, `${name} after ${at}`).toBe(false);
        expect(comparable(now), `${name} after ${at}`).toEqual(comparable(whole));
      }
    }
    expect(points).toBeGreaterThan(recorded(one).length);
  });
  it("control: a snapshot without the turns, once a turn has closed, gives another conversation", () => {
    const one = packages[2] as Package;
    const events = (played(one).find((run) => turns(run.events).length > 0) as { events: Raw[] }).events;
    const past = read(events).result();
    expect(past.turns?.length).toBeGreaterThan(0);
    const reader = read([{ type: "messages.snapshot", seq: 0, messages: past.messages } as Raw]);
    expect(reader.needsResync).toBe(false);
    expect(reader.result().turns ?? []).not.toEqual(past.turns);
  });

  /** What a result must not say: a failure sign beside another outcome, or a failure without its sign; a refusal as a failure. */
  const wrong = (event: Raw): boolean => type(event) === "tool.done" && ((event["isError"] === true) !== (event["outcome"] === "error") || (event["outcome"] === "denied" && (event["isError"] !== undefined || event["errorText"] !== undefined || event["errorCode"] !== undefined)));
  it.each(shown)("%s: a failed result has both signs, any other has none, and a refusal is no failure", (_name, one) => {
    for (const { name, events } of played(one)) expect(events.filter(wrong), name).toEqual([]);
  });
  it("control: each planted contradiction of a result is found", () => {
    const planted = (more: Raw): Raw => ({ type: "tool.done", seq: 0, toolCallId: "c", content: [], ...more });
    expect([planted({ outcome: "ok", isError: true }), planted({ outcome: "error" }), planted({ outcome: "denied", errorText: "no" })].map(wrong)).toEqual([true, true, true]);
    expect([planted({ outcome: "ok" }), planted({ outcome: "error", isError: true }), planted({ outcome: "denied" })].map(wrong)).toEqual([false, false, false]);
  });
  it.each(shown)("%s: a turn that waits does not close as stopped at will or for a tool", (_name, one) => {
    for (const { name, events } of played(one)) expect(events.filter((event) => failed(event) === "paused" && ["stop", "tool_call"].includes(String(event["finishReason"]))), name).toEqual([]);
  });
  it.each(shown)("%s: a nested turn names a turn that is there, and the call that started it", (_name, one) => {
    for (const { name, events } of played(one)) {
      const started = new Set<unknown>();
      const calls = new Map<unknown, unknown>();
      const messages = new Map<unknown, unknown>();
      for (const event of events) {
        if (type(event) === "subagent.start") {
          expect(started.has(event["parentTurnId"]) && event["parentTurnId"] !== event["turnId"], `${name}: parent`).toBe(true);
          if (event["toolCallId"] !== undefined) expect(calls.get(event["toolCallId"]), `${name}: call`).toBe(event["parentTurnId"]);
          expect(events.filter((other) => type(other) === "subagent.done" && other["turnId"] === event["turnId"]).map((other) => other["parentTurnId"]), name).toEqual([event["parentTurnId"]]);
        }
        if (type(event) === "turn.start" || type(event) === "subagent.start") started.add(event["turnId"]);
        if (type(event) === "message.start") messages.set(event["id"], event["turnId"]);
        if (type(event) === "tool.start") calls.set(event["toolCallId"], event["turnId"] ?? messages.get(event["messageId"]));
      }
    }
  });
  it.each(shown)("%s: no result has a view that its native did not carry, and the data of one that did is view data", (_name, one) => {
    for (const { name, from, events } of played(one)) {
      const native = JSON.stringify(from.natives);
      for (const event of events) {
        const ui = type(event) === "tool.done" ? ((event["_meta"] as Raw | undefined)?.["ui"] as Raw | undefined) : undefined;
        if (ui === undefined) continue;
        expect(native, name).toContain('"ui":');
        if (typeof ui["resourceUri"] === "string" && ui["resourceUri"] !== "" && native.includes('"structuredContent":{')) expect(event["uiData"], name).toBeDefined();
      }
    }
  });
  it.each(shown)("%s: a block that holds a native part whole says nothing of a part left out", (_name, one) => {
    for (const { name, events } of played(one)) for (const block of events.map((event) => event["block"] as Raw | undefined)) {
      if (block?.["type"] === "provider-raw" && block["partial"] !== undefined) expect(block["partial"], name).toBe(true);
    }
  });
  it.each(shown)("%s: no report on an input is in any output, and no late result comes from the end of the stream", (_name, one) => {
    for (const { name, events, from } of played(one)) {
      expect(events.filter((event) => type(event) === "input.update"), name).toEqual([]);
      const natives = from.natives;
      const step = Math.max(1, Math.floor(natives.length / 6));
      for (let end = 0; end < natives.length; end += step) {
        const normalizer = one.make({ invokeId: "i" });
        for (const native of natives.slice(0, end)) normalizer.push(native as never);
        expect((normalizer.flush() as unknown as Raw[]).filter((event) => type(event) === "tool.late.result"), `${name} cut at ${end}`).toEqual([]);
      }
    }
  });
});

describe("what a reader holds as it was sent", () => {
  const start: Raw[] = [{ type: "turn.start", seq: 0, turnId: "t", threadId: "h" }, { type: "message.start", seq: 1, id: "m", role: "assistant", turnId: "t", threadId: "h" }];
  it("a result that says both ok and failed keeps both, and the reader goes on", () => {
    const reader = read([...start, { type: "tool.start", seq: 2, toolCallId: "c", name: "f", messageId: "m" }, { type: "tool.done", seq: 3, toolCallId: "c", content: [], outcome: "ok", isError: true }]);
    expect(reader.needsResync).toBe(false);
    expect(reader.result().messages.flatMap((message) => message.content)).toContainEqual(expect.objectContaining({ type: "tool-result", outcome: "ok", isError: true }));
  });
  it("a turn that waits and names an ordinary reason is valid, and its record keeps it", () => {
    const asks = [{ askId: "q", kind: "approval" }];
    const reader = read([...start, { type: "message.end", seq: 2, id: "m" }, { type: "hitl.ask", seq: 3, turnId: "t", ...asks[0] }, { type: "turn.done", seq: 4, turnId: "t", outcome: { type: "paused", asks }, finishReason: "stop" }]);
    expect(reader.needsResync).toBe(false);
    expect(reader.result().turns?.[0]).toMatchObject({ outcome: { type: "paused", asks }, finishReason: "stop" });
  });
  it("a notice of a part and what a provider needs back stay on the block, in a message and in a result", () => {
    const block = { type: "provider-raw", vendor: "v", raw: { reason: "unknown" }, partial: true, providerMetadata: { v: { signature: "s" } } };
    const reader = read([...start, { type: "content.block", seq: 2, messageId: "m", block }, { type: "tool.start", seq: 3, toolCallId: "c", name: "f", messageId: "m" }, { type: "tool.done", seq: 4, toolCallId: "c", content: [block], outcome: "ok" }]);
    expect(reader.needsResync).toBe(false);
    const held = reader.result().messages.flatMap((message) => message.content) as unknown as Raw[];
    expect(held.filter((one) => one["type"] === "provider-raw")).toEqual([block]);
    expect(held.find((one) => one["type"] === "tool-result")?.["content"]).toEqual([block]);
  });
});
