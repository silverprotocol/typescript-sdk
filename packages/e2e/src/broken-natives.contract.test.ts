// Contract cases for natives that a package cannot map: every member of the recorded natives, broken in turn. Whatever comes,
// nothing is thrown, every event is valid, and what could not be read leaves a sign that holds nothing of it.
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { AgEvent as AgEventSchema, type AgEvent, type JsonValue } from "@silverprotocol/core";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { createPiNormalizer } from "@silverprotocol/pi";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { overPiRecords } from "./pi-record.js";
import { splitHostCompleteMarker } from "./replay.js";

type Raw = Record<string, unknown>;
type Step = string | number;
interface Normalizer {
  push(native: never): AgEvent[];
  flush(): AgEvent[];
}
interface Package {
  readonly name: string;
  readonly make: (hostCompletion: boolean) => Normalizer;
  /** Where the framework's own native starts in a recorded one. */
  readonly root: readonly Step[];
  /** The members whose word says what a native, an item or a part is; `[]` stands for any place in a list. */
  readonly kinds: readonly string[];
}
const packages: Package[] = [
  { name: "claude", make: () => createClaudeNormalizer({ invokeId: "i" }) as Normalizer, root: [], kinds: ["type", "message.content[].type", "event.type", "event.content_block.type", "event.delta.type"] },
  { name: "openai", make: (hostCompletion) => createOpenaiNormalizer({ invokeId: "i", hostCompletion }) as Normalizer, root: [], kinds: ["type", "data.type", "data.event.type", "item.rawItem.type"] }, // `item.type` repeats the event's `name`, and is not read
  { name: "adk", make: (hostCompletion) => createAdkNormalizer({ invokeId: "i", hostCompletion }) as Normalizer, root: [], kinds: [] }, // its parts carry no such word: see below
  { name: "vercel", make: () => createVercelNormalizer({ invokeId: "i" }) as Normalizer, root: [], kinds: ["type"] },
  { name: "pi", make: () => overPiRecords(createPiNormalizer({ invokeId: "i" })) as Normalizer, root: ["event"], kinds: ["type", "message_end/assistant message.content[].type", "assistantMessageEvent.type"] }, // an app's own `role` goes out whole, by the README; the other places repeat a message
];

const corpus = new URL("../corpus/", import.meta.url);
interface Recording {
  readonly name: string;
  readonly natives: JsonValue[];
  readonly completed: boolean;
}
const recorded = (one: Package): Recording[] => readdirSync(corpus).sort().flatMap((folder) => {
  const file = new URL(`${folder}/${one.name}.native.json`, corpus);
  if (!existsSync(file)) return [];
  const { native, hostCompleted } = splitHostCompleteMarker(JSON.parse(readFileSync(file, "utf8")) as JsonValue[]);
  return [{ name: folder, natives: native, completed: hostCompleted }];
});

const at = (value: unknown, path: readonly Step[]): unknown => path.reduce<unknown>((inner, step) => (typeof inner === "object" && inner !== null ? (inner as Raw)[step] : undefined), value);
/** A copy of a native with one place changed; `undefined` takes the member away. */
const changed = (native: JsonValue, path: readonly Step[], value: unknown): JsonValue => {
  if (path.length === 0) return value as JsonValue;
  const copy = structuredClone(native);
  const holder = at(copy, path.slice(0, -1)) as Raw;
  const last = path[path.length - 1] as Step;
  if (value !== undefined) holder[last] = value;
  else if (Array.isArray(holder)) holder.splice(Number(last), 1);
  else delete holder[last];
  return copy;
};
const spelled = (path: readonly Step[]): string => path.map((step) => (typeof step === "number" ? "[]" : `.${step}`)).join("").replace(/^\./, "");
/** What a native is, for telling the pairs of kind and member apart. */
const kindOf = (native: unknown): string => [at(native, ["type"]), at(native, ["subtype"]), at(native, ["name"]), at(native, ["data", "type"]), at(native, ["data", "event", "type"]), at(native, ["item", "type"]), at(native, ["event", "type"]), at(native, ["message", "role"])]
  .filter((word) => typeof word === "string").join("/");

interface Place {
  readonly from: Recording;
  readonly index: number;
  readonly path: readonly Step[];
}
/** The first place of each pair of kind and member, in the order of the recordings. */
const places = (one: Package): Map<string, Place> => {
  const found = new Map<string, Place>();
  const walk = (value: unknown, path: Step[], kind: string, from: Recording, index: number): void => {
    const key = `${kind} ${spelled(path)}`;
    if (!found.has(key)) found.set(key, { from, index, path: [...one.root, ...path] });
    if (path.length > 12 || typeof value !== "object" || value === null) return;
    if (Array.isArray(value)) value.forEach((inner, step) => walk(inner, [...path, step], kind, from, index));
    else for (const [step, inner] of Object.entries(value)) walk(inner, [...path, step], kind, from, index);
  };
  for (const from of recorded(one)) from.natives.forEach((native, index) => {
    const own = at(native, one.root);
    walk(own, [], kindOf(own), from, index);
  });
  return found;
};

interface Run {
  readonly events: Raw[];
  /** The events that the push of the native in question gave. */
  readonly own: Raw[];
}
/** A recording to its end, with one native in another form. */
const play = (one: Package, { from, index }: Place, native: JsonValue): Run => {
  const normalizer = one.make(from.completed);
  const events: AgEvent[] = [];
  let own: AgEvent[] = [];
  from.natives.forEach((recordedNative, step) => {
    const given = normalizer.push((step === index ? native : recordedNative) as never);
    if (step === index) own = given;
    events.push(...given);
  });
  if (from.completed) events.push(...normalizer.push({ type: "__host_complete__" } as never));
  events.push(...normalizer.flush());
  return { events: events as unknown as Raw[], own: own as unknown as Raw[] };
};
const played = new Map<string, Run>();
/** The same recording as it is. */
const whole = (one: Package, place: Place): Run => {
  const key = `${one.name} ${place.from.name} ${place.index}`;
  let run = played.get(key);
  if (!run) played.set(key, (run = play(one, place, place.from.natives[place.index] as JsonValue)));
  return run;
};

const notice = (event: Raw): boolean => /^ext\.[^.]+\.unparsed$/.test(String(event["type"]));
/** What in an event says that something came and was not read. */
const signs = (events: readonly Raw[]): number => events.filter((event) => notice(event) || event["type"] === "error").length + (JSON.stringify(events).match(/"partial":true/g) ?? []).length;
const ENVELOPE = new Set(["type", "seq", "turnId", "threadId", "messageId", "timestamp", "stepId", "sourceId"]);
const NOTICE = new Set(["unit", "reason", "name"]);
/** What is wrong with a run, whatever the fault was. */
const faults = (events: readonly Raw[]): string[] => events.flatMap((event, seq) => [
  ...(event["seq"] === seq ? [] : [`seq ${String(event["seq"])} at ${seq}`]),
  ...(AgEventSchema.safeParse(event).success ? [] : [`not valid: ${String(event["type"])}`]),
  ...(notice(event) ? Object.keys(event).filter((key) => !ENVELOPE.has(key) && !NOTICE.has(key)).map((key) => `a notice with ${key}`) : []),
  ...(notice(event) && event["name"] !== undefined && !/^[A-Za-z0-9_.-]{1,64}$/.test(String(event["name"])) ? ["a notice with a name that is no plain word"] : []),
]);
const tried = (name: string, run: () => Run, more: (run: Run) => string[] = () => []): string[] => {
  try {
    const result = run();
    return [...faults(result.events), ...more(result)].slice(0, 2).map((fault) => `${name}: ${fault}`);
  } catch (error) {
    return [`${name}: throws ${String(error).slice(0, 80)}`];
  }
};

const VALUES: readonly JsonValue[] = [null, true, 0, "", "x", [], {}];
const typeOf = (value: unknown): string => (value === null ? "null" : Array.isArray(value) ? "list" : typeof value);
const MARK = "PLANTED-4711";
const shown = packages.map((one): [string, Package] => [one.name, one]);
const worded = shown.filter(([, one]) => one.kinds.length > 0);

/** The usual run takes every eighth member. ALL_FAULTS=1, before a release, takes all of them. */
const step = process.env["ALL_FAULTS"] === "1" ? 1 : 8;

describe("a native that is broken in one place", () => {
  it.each(shown)("%s: something else in place of a whole native leaves a sign, and stops nothing", (_name, one) => {
    const wrong = [...places(one)].filter(([, place]) => place.path.length === one.root.length).flatMap(([key, place]) => VALUES.flatMap((value) => {
      const plain = whole(one, place);
      return tried(`${key} as ${JSON.stringify(value)}`, () => play(one, place, changed(place.from.natives[place.index] as JsonValue, one.root, value)), ({ events, own }) => (signs(events) > signs(plain.events) || (signs(plain.own) > 0 && signs(own) > 0) ? [] : ["no sign"]));
    }));
    expect(wrong).toEqual([]);
  }, 600_000);
  it.each(shown)("%s: a member that is missing, or holds another type, stops nothing", (_name, one) => {
    const wrong = [...places(one)].filter(([, place]) => place.path.length > one.root.length).filter((_place, index) => index % step === 0).flatMap(([key, place]) => {
      const native = place.from.natives[place.index] as JsonValue;
      const held = typeOf(at(native, place.path));
      return [undefined, ...VALUES.filter((value) => typeOf(value) !== held)].flatMap((value) => tried(`${key} as ${value === undefined ? "nothing" : JSON.stringify(value)}`, () => play(one, place, changed(native, place.path, value))));
    });
    expect(wrong).toEqual([]);
  }, 1_800_000);
});

describe("a unit of a kind that the package does not know", () => {
  /** The unit that holds a member, with another word in it and a member of a fresh name that holds the mark. */
  const unknown = (native: JsonValue, path: readonly Step[], word: string): JsonValue => changed(changed(native, path, word), [...path.slice(0, -1), "zzFresh"], MARK);
  const text = (events: readonly Raw[]): string => {
    const blocks = new Map<unknown, string>();
    for (const event of events) if (typeof event["delta"] === "string") blocks.set(event["id"], (blocks.get(event["id"]) ?? "") + event["delta"]);
    return JSON.stringify(events) + [...blocks.values()].join("\n");
  };
  const quiet = (one: Package, place: Place, { events, own }: Run): string[] => [
    ...(signs(events) > signs(whole(one, place).events) || (signs(whole(one, place).own) > 0 && signs(own) > 0) ? [] : ["no sign"]),
    ...(text(events).includes(MARK) ? ["the mark goes out"] : []),
  ];
  it.each(worded)("%s: leaves a sign with its name, and nothing of what it held", (_name, one) => {
    const chosen = [...places(one)].filter(([key, place]) => (one.kinds.includes(spelled(place.path.slice(one.root.length))) || one.kinds.includes(key)) && typeof at(place.from.natives[place.index], place.path) === "string");
    expect(one.kinds.filter((kind) => !chosen.some(([key, place]) => key === kind || spelled(place.path.slice(one.root.length)) === kind))).toEqual([]);
    const long = `${MARK}${"z".repeat(65 - MARK.length)}`;
    const wrong = chosen.flatMap(([key, place]) => {
      const native = place.from.natives[place.index] as JsonValue;
      return [
        ...tried(key, () => play(one, place, unknown(native, place.path, "zz_new.kind-1")), (run) => quiet(one, place, run)),
        ...tried(`${key}, a long name`, () => play(one, place, unknown(native, place.path, long)), (run) => quiet(one, place, run)),
      ];
    });
    expect(wrong).toEqual([]);
  }, 600_000);
  it("openai: a word that repeats another changes nothing", () => {
    const one = packages[1] as Package;
    const repeats = [...places(one)].filter(([, place]) => spelled(place.path) === "item.type");
    expect(repeats.length).toBeGreaterThan(0);
    for (const [key, place] of repeats) expect(play(one, place, changed(place.from.natives[place.index] as JsonValue, place.path, "zz_new.kind-1")).events, key).toEqual(whole(one, place).events);
  });
  it("adk: a part of which no member is known leaves a sign, and nothing of what it held", () => {
    const one = packages[2] as Package;
    const chosen = [...places(one)].filter(([, place]) => spelled(place.path) === "content.parts[]");
    expect(chosen.length).toBeGreaterThan(0);
    expect(chosen.flatMap(([key, place]) => tried(key, () => play(one, place, changed(place.from.natives[place.index] as JsonValue, place.path, { zzFresh: MARK })), (run) => quiet(one, place, run)))).toEqual([]);
  }, 600_000);
  it.each(shown)("%s: a new member beside a known kind is told at most once in a turn", (_name, one) => {
    const wrong = [...places(one)].filter(([, place]) => place.path.length === one.root.length).flatMap(([key, place]) => {
      const native = place.from.natives[place.index] as JsonValue;
      if (typeOf(at(native, one.root)) !== "object") return [];
      return tried(key, () => play(one, place, changed(native, [...one.root, "zzFresh"], MARK)), ({ events }) => {
        const told = events.filter((event) => notice(event) && event["unit"] === "member").map((event) => JSON.stringify([event["turnId"], event["reason"], event["name"]]));
        return new Set(told).size === told.length ? [] : ["told twice"];
      });
    });
    expect(wrong).toEqual([]);
  }, 600_000);
});

describe("the checks themselves", () => {
  it("find a gap in the numbers, an event that is not valid, and a notice that holds what it should not", () => {
    expect(faults([{ type: "turn.start", seq: 1, turnId: "t", threadId: "h" }])).toEqual(["seq 1 at 0"]);
    expect(faults([{ type: "text.delta", seq: 0 }])).toEqual(["not valid: text.delta"]);
    expect(faults([{ type: "ext.v.unparsed", seq: 0, unit: "event", reason: "unknown", raw: 1 }])).toContain("a notice with raw");
    expect(faults([{ type: "ext.v.unparsed", seq: 0, unit: "event", reason: "unknown", name: "a b" }])).toContain("a notice with a name that is no plain word");
  });
  it("find a package that throws", () => {
    expect(tried("x", () => { throw new Error("no"); })).toEqual(["x: throws Error: no"]);
  });
});
