// Contract cases for the input of a Claude Agent SDK call: with partial messages the framework sends the model's pieces and then its
// whole message, and the two can hold different inputs. The natives are made, not recorded; the recorded ones are read at the end.
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { AgEvent as AgEventSchema, type AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Json = { [k: string]: JsonValue };
const usage = { input_tokens: 1, output_tokens: 1 };
const base = { session_id: "s1", parent_tool_use_id: null };
const piece = (event: Json): Json => ({ type: "stream_event", uuid: "p", ...base, event });
const starts = piece({ type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage } });
const call = (id: string, name: string, input: JsonValue): Json => ({ type: "tool_use", id, name, input });
const opens = (id: string, name: string): Json => piece({ type: "content_block_start", index: 0, content_block: call(id, name, {}) });
const args = (text: string): Json => piece({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: text } });
const stops = piece({ type: "content_block_stop", index: 0 });
const whole = (id: string, name: string, input: JsonValue): Json => ({ type: "assistant", uuid: "a", ...base, message: { id: "m1", type: "message", role: "assistant", model: "m", content: [call(id, name, input)], stop_reason: null, usage } });
const ends = [piece({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } }), piece({ type: "message_stop" })];
const parked = (id: string, name: string, input: Json): Json => ({ type: "result", subtype: "success", uuid: "r", session_id: "s1", is_error: false, num_turns: 1, result: "", stop_reason: "tool_deferred", usage, modelUsage: {}, permission_denials: [], deferred_tool_use: { id, name, input } });

interface Instance {
  readonly id: string;
  readonly name: string;
  /** What the model's pieces concatenate to. */
  readonly pieces: string;
  /** The input that the framework's whole message holds for the call. */
  readonly input: Json;
}
/** The stream of the item: the block's start, the pieces, the whole message, the block's end. */
const stream = (one: Instance, parts: { whole?: boolean; end?: boolean } = {}): Json[] => [
  starts,
  opens(one.id, one.name),
  args(one.pieces),
  ...(parts.whole === false ? [] : [whole(one.id, one.name, one.input)]),
  ...(parts.end === false ? [] : [stops, ...ends]),
];
const withoutStreamEvents = (natives: Json[]): Json[] => natives.filter((native) => native["type"] !== "stream_event");

interface Run {
  /** The events of each `push()`, in order, and those of `flush()` last. */
  readonly byPush: AgEvent[][];
  readonly events: AgEvent[];
}
function run(natives: Json[]): Run {
  const normalizer = createClaudeNormalizer({ invokeId: "i" });
  const byPush = natives.map((native) => normalizer.push(native));
  byPush.push(normalizer.flush());
  const events = byPush.flat();
  for (const event of events) expect(AgEventSchema.safeParse(event).success, JSON.stringify(event)).toBe(true);
  return { byPush, events };
}
const assembled = (events: AgEvent[], id: string): JsonValue[] => events.flatMap((e) => (e.type === "tool.args.assembled" && e.toolCallId === id ? [e.input as JsonValue] : []));
const deltas = (events: AgEvent[], id: string): string => events.flatMap((e) => (e.type === "tool.args.delta" && e.toolCallId === id ? [e.delta] : [])).join("");
function folded(events: AgEvent[], id: string): { inputs: JsonValue[]; needsResync: boolean } {
  const fold = new Reducer();
  for (const event of events) fold.push(event);
  const inputs = fold.result().messages.flatMap(({ content }) => content.flatMap((b) => (b.type === "tool-call" && b.toolCallId === id ? [b.input as JsonValue] : [])));
  return { inputs, needsResync: fold.needsResync };
}

/** What leg (a) asks of a run of the stream; the list of what it finds wrong, so that the controls can show it fails. */
function faults(one: Instance, natives: Json[], { byPush, events }: Run): string[] {
  const found: string[] = [];
  const inputs = assembled(events, one.id);
  if (inputs.length !== 1) found.push(`${inputs.length} tool.args.assembled for the call, not one`);
  const at = natives.findIndex((native) => native["type"] === "assistant");
  if (assembled(byPush[at] ?? [], one.id).length !== 1) found.push("the event is not among those that push() returned for the whole message");
  if (JSON.stringify(inputs[0]) !== JSON.stringify(one.input)) found.push("its input is not the whole message's");
  if (deltas(events, one.id) !== one.pieces) found.push("the pieces are not the model's own");
  const fold = folded(events, one.id);
  if (fold.needsResync) found.push("the fold needs a reload");
  if (JSON.stringify(fold.inputs) !== JSON.stringify([one.input])) found.push("the fold does not hold the whole message's input on the call's block");
  return found;
}

const PLAN: Instance = { id: "t1", name: "ExitPlanMode", pieces: "{}", input: { plan: "# Plan", planFilePath: "/srv/plans/a.md" } };
const OTHER_PLAN: Instance = { id: "t2", name: "ExitPlanMode", pieces: "{}", input: { plan: "# Another plan", planFilePath: "/srv/plans/b.md", allowedPrompts: [] } };
/** A second tool, whose whole message differs from its pieces in one member. */
const EDIT: Instance = { id: "t3", name: "Edit", pieces: '{"file_path":"b.txt","old_string":"a","new_string":"b"}', input: { file_path: "b.txt", old_string: "a", new_string: "b", replace_all: false } };

describe("the input of a Claude Agent SDK call, with partial messages and without", () => {
  it.each([PLAN, OTHER_PLAN])("with them: one tool.args.assembled, from the push of the whole message, with that message's input; the pieces stay the model's; the fold holds it ($id)", (one) => {
    const natives = stream(one);
    expect(faults(one, natives, run(natives))).toEqual([]);
  });

  it.each([PLAN, OTHER_PLAN])("without them: the same input ($id)", (one) => {
    const natives = withoutStreamEvents(stream(one));
    expect(natives).toHaveLength(1);
    expect(assembled(run(natives).events, one.id)).toEqual([one.input]);
    expect(assembled(run(stream(one)).events, one.id)).toEqual(assembled(run(natives).events, one.id));
  });

  it.each([PLAN, OTHER_PLAN])("a pause for the call adds no second one, and the question names a call whose stored input is the whole message's ($id)", (one) => {
    const natives = [...stream(one), parked(one.id, one.name, one.input)];
    const { events } = run(natives);
    expect(assembled(events, one.id)).toEqual([one.input]);
    const close = events.filter((e) => e.type === "turn.done");
    expect(close).toHaveLength(1);
    const outcome = (close[0] as { outcome?: unknown }).outcome as { type?: string; asks?: Array<{ toolCallId?: string }> };
    expect(outcome.type).toBe("paused");
    expect(outcome.asks).toHaveLength(1);
    const asked = outcome.asks?.[0]?.toolCallId;
    expect(asked).toBe(one.id);
    expect(folded(events, String(asked))).toEqual({ inputs: [one.input], needsResync: false });
  });

  it("a pause whose own input is another one than the whole message's: the one event still has the whole message's", () => {
    const read: Instance = { id: "t4", name: "Read", pieces: '{"file_path":"a.txt"}', input: { file_path: "a.txt" } };
    const { events } = run([...stream(read), parked(read.id, read.name, { file_path: "/srv/work/a.txt" })]);
    expect(assembled(events, read.id)).toEqual([read.input]);
    expect(folded(events, read.id)).toEqual({ inputs: [read.input], needsResync: false });
    const outcome = (events.find((e) => e.type === "turn.done") as { outcome?: { asks?: Array<{ toolCallId?: string }> } } | undefined)?.outcome;
    expect(outcome?.asks?.map((ask) => ask.toolCallId)).toEqual([read.id]);
  });

  it("a second tool, whose whole message differs from its pieces in one member: the same, with partial messages and without", () => {
    expect(JSON.parse(EDIT.pieces)).not.toEqual(EDIT.input);
    const natives = stream(EDIT);
    expect(faults(EDIT, natives, run(natives))).toEqual([]);
    expect(assembled(run(withoutStreamEvents(natives)).events, EDIT.id)).toEqual([EDIT.input]);
  });

  it("no whole message before the end of the block: the pieces give the input; no end of the block either: none at flush", () => {
    for (const one of [PLAN, OTHER_PLAN, EDIT]) {
      expect(assembled(run(stream(one, { whole: false })).events, one.id), one.id).toEqual([JSON.parse(one.pieces)]);
      const cut = run(stream(one, { whole: false, end: false }));
      expect(assembled(cut.events, one.id), one.id).toEqual([]);
      expect(cut.byPush.at(-1)?.some((e) => e.type === "tool.args.assembled"), one.id).toBe(false);
    }
  });

  describe("controls: what the cases above ask is not met by", () => {
    const natives = stream(EDIT);
    const good = run(natives);
    const at = natives.findIndex((native) => native["type"] === "assistant");
    const event = good.byPush[at]?.find((e) => e.type === "tool.args.assembled");
    const moved = (to: number, change: (e: AgEvent) => AgEvent = (e) => e): Run => {
      const byPush = good.byPush.map((events, index) => (index === at ? events.filter((e) => e !== event) : [...events]));
      if (event) byPush[to]?.push(change(event));
      return { byPush, events: byPush.flat() };
    };
    it("the control's ground: the run as it is has no fault", () => {
      expect(event).toBeDefined();
      expect(faults(EDIT, natives, good)).toEqual([]);
    });
    it("a normalizer that emits the reassembled pieces where the whole message holds another input", () => {
      expect(faults(EDIT, natives, moved(at, (e) => ({ ...e, input: JSON.parse(EDIT.pieces) }) as AgEvent))).toContain("its input is not the whole message's");
    });
    it("one that emits the event at the end of the block", () => {
      const end = natives.findIndex((native) => native === stops);
      expect(faults(EDIT, natives, moved(end))).toContain("the event is not among those that push() returned for the whole message");
    });
    it("one that emits a second one on the result frame", () => {
      const paused = [...natives, parked(EDIT.id, EDIT.name, EDIT.input)];
      const ran = run(paused);
      expect(faults(EDIT, paused, ran)).toEqual([]);
      const twice: Run = { byPush: ran.byPush, events: [...ran.events, event as AgEvent] };
      expect(faults(EDIT, paused, twice)).toContain("2 tool.args.assembled for the call, not one");
    });
  });
});

// The recorded runs: each call has one `tool.args.assembled`, with the input of the whole frame that holds the call.
const corpus = new URL("../corpus/", import.meta.url);
interface Recording {
  readonly name: string;
  readonly natives: Json[];
}
const recordings: Recording[] = readdirSync(corpus).sort().flatMap((folder) => {
  const file = new URL(`${folder}/claude.native.json`, corpus);
  if (!existsSync(file)) return [];
  const natives = (JSON.parse(readFileSync(file, "utf8")) as JsonValue[]).filter((n): n is Json => typeof n === "object" && n !== null && !Array.isArray(n));
  return [{ name: folder, natives }];
});
const partial = recordings.filter(({ natives }) => natives.some((native) => native["type"] === "stream_event"));
/** The calls of the whole frames, by id: the input of the last whole frame that holds the call. */
function wholeInputs(natives: Json[]): Map<string, JsonValue> {
  const inputs = new Map<string, JsonValue>();
  for (const native of natives) {
    if (native["type"] !== "assistant") continue;
    const content = (native["message"] as Json | undefined)?.["content"];
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const one = block as Json;
      if (one["type"] === "tool_use" && typeof one["id"] === "string") inputs.set(one["id"], one["input"] ?? null);
    }
  }
  return inputs;
}

describe("the recorded runs with partial messages", () => {
  it("there are some, and they hold calls", () => {
    expect(partial.length).toBeGreaterThan(0);
    expect(partial.reduce((sum, { natives }) => sum + wholeInputs(natives).size, 0)).toBeGreaterThan(0);
  });
  it.each(partial.map((one) => [one.name, one] as const))("%s: each call has one tool.args.assembled, with the input of the whole frame that holds it", (_, { natives }) => {
    const normalizer = createClaudeNormalizer({ invokeId: "i" });
    const events = [...natives.flatMap((native) => normalizer.push(native)), ...normalizer.flush()];
    const wholes = wholeInputs(natives);
    for (const [id, input] of wholes) expect(assembled(events, id), id).toEqual([input]);
    // No call of the events is without a whole frame, and none of the whole frames is without its call.
    const started = events.flatMap((e) => (e.type === "tool.start" ? [e.toolCallId] : []));
    expect([...new Set(started)].sort()).toEqual([...wholes.keys()].sort());
  });
});
