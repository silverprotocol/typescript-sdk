// Reads a package's own lists (mapping.json) and the small runs beside its tests, and finds the natives that an entry means.
import type { AgEvent } from "@silverprotocol/core";
import { existsSync, readdirSync, readFileSync } from "node:fs";

export type Raw = Record<string, unknown>;
export type Place = readonly [event: string, path: string];
export interface Sample {
  natives: unknown[];
  reaches: Place[];
  /** Host options that the run needs, beside those on request. */
  options?: Raw;
}
interface Named {
  id: string;
  native: string;
  within?: string;
  member?: string;
  alsoSpelled?: { native?: string; member?: string }[];
}
export interface Kind extends Named {
  orMember?: string;
  byMemberName?: true;
  unit: "event" | "part";
  known?: string[];
}
/** A member of an object, or a named set of them; without `at` the set is the object itself. */
export type Member = string | { set: string; at?: string };
export interface Carried extends Named {
  position?: string;
  in: Place;
  alsoIn?: Place[];
  frameKind?: string;
  members?: Member[];
}
export interface NotCarried extends Named {
  position?: string;
}
/** An event that exists only with an option, or one kind of it. */
export type OnlyThen = string | { event: string; kind: string };
export interface Lists {
  kinds: Kind[];
  carried: Carried[];
  notCarried: NotCarried[];
  onRequest: (Named & { option: string; holds: "text" | "number" | "object" | "boolean"; places: { at: Place; instead?: { fixed?: string; says?: string } }[]; onlyThen?: OnlyThen[]; leavesWithIt?: Place[] })[];
  failures: { id: string; none?: true; places?: Place[]; byDefault?: "request" | "tool" | "own words" | "app's words" | "tool's words" | "framework sentence" }[];
  goesBack: { id: string; places: Place[] }[];
  sentences: { text: string; at: Place[]; varies?: "number" | "then own words" }[];
  ownWords: { text: string }[];
  sets?: Record<string, Member[]>;
  errorTextOption: string;
}
export interface Published {
  lists: Lists;
  /** By the id of an entry. */
  samples: Record<string, Sample[]>;
}

const script = (await import(/* @vite-ignore */ new URL("../../../scripts/render-mapping.mjs", import.meta.url).href)) as { parsePath(path: string): string[]; problems(data: unknown): string[] };
export const { parsePath } = script;

/** The lists of the package in a folder, or what is wrong with them, in words. */
export function readPublished(folder: URL): Published | string {
  const read = (file: string): unknown => JSON.parse(readFileSync(new URL(file, folder), "utf8"));
  if (!existsSync(new URL("mapping.json", folder))) return "it has no mapping.json";
  const lists = read("mapping.json") as Lists;
  const wrong = script.problems(lists);
  if (wrong.length > 0) return wrong.join("; ");
  const { _: _about, ...samples } = (existsSync(new URL("src/mapping-samples.json", folder)) ? read("src/mapping-samples.json") : {}) as Record<string, Sample[]>;
  return { lists, samples };
}

/** Every holder of the last member of a path, and that member's name in it. */
export function holders(value: unknown, steps: readonly string[]): [Raw, string][] {
  const [step = "", ...rest] = steps;
  if (typeof value !== "object" || value === null) return [];
  const names = step === "[]" ? (Array.isArray(value) ? Object.keys(value) : []) : step === "*" ? Object.keys(value) : Object.hasOwn(value, step) ? [step] : [];
  return rest.length === 0 ? names.map((name) => [value as Raw, name]) : names.flatMap((name) => holders((value as Raw)[name], rest));
}
const joined = (before: string, path: string): string => `${before}${before === "" || path === "" || /^[[.]/.test(path) ? "" : "."}${path}`;
/** The member paths that a list names, its sets spelled out. */
export const spelledOut = (members: readonly Member[], sets: Record<string, Member[]> = {}, before = ""): string[] =>
  members.flatMap((one) => (typeof one === "string" ? [joined(before, one)] : spelledOut(sets[one.set] ?? [], sets, joined(before, one.at ?? ""))));
export const valuesAt = (value: unknown, path: string): unknown[] => holders(value, parsePath(path)).map(([holder, name]) => holder[name]);
/** What stands at a place of a stream. */
export const at = (events: readonly Raw[], [event, path]: Place): unknown[] => events.filter(({ type }) => type === event).flatMap((one) => valuesAt(one, path));
/** The stream without some places and some kinds of events, numbered anew. */
export const without = (events: readonly Raw[], places: readonly Place[], types: readonly OnlyThen[] = []): Raw[] => {
  const kept = structuredClone(events.filter(({ type, kind }) => !types.some((one) => (typeof one === "string" ? one === type : one.event === type && one.kind === kind))));
  for (const [event, path] of places) for (const one of kept.filter(({ type }) => type === event)) for (const [holder, name] of holders(one, parsePath(path))) {
    delete holder[name];
    // A block that holds the original is no notice any more (spec §12), so its mark goes with the place.
    if (name === "raw") delete holder["partial"];
  }
  // An object or a list that held nothing else is gone with it.
  return kept.map((one, seq) => ({ ...(pruned(one) as Raw), seq }));
};
const pruned = (value: unknown): unknown => {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) {
    const left = value.map(pruned).filter((one) => one !== undefined);
    return left.length > 0 ? left : undefined; // an empty list and none are the same here, in both streams
  }
  const left = Object.entries(value).map(([name, one]) => [name, pruned(one)] as const).filter(([, one]) => one !== undefined);
  return left.length > 0 ? Object.fromEntries(left) : undefined;
};

export const NOTHING = Symbol("no value");
/** The natives of a sample with a value where `{"$plant": …}` stands; NOTHING takes the member away. A text can have words
 *  `$before` and `$after` it in the same mark, where the framework tells a failure by its own words. */
export const planted = (natives: readonly unknown[], value: unknown): unknown[] => {
  const set = (one: unknown): unknown => {
    if (typeof one !== "object" || one === null) return one;
    if ("$plant" in one) return typeof value === "string" ? `${String((one as Raw)["$before"] ?? "")}${value}${String((one as Raw)["$after"] ?? "")}` : value;
    if (Array.isArray(one)) return one.map(set).filter((each) => each !== NOTHING);
    return Object.fromEntries(Object.entries(one).map(([name, each]) => [name, set(each)] as const).filter(([, each]) => each !== NOTHING));
  };
  return set(natives) as unknown[];
};

export interface Recorded {
  name: string;
  natives: unknown[];
}
/** The recordings of a package. `file` is what its natives are called there. */
export function recordings(file: string): Recorded[] {
  const corpus = new URL("../corpus/", import.meta.url);
  return readdirSync(corpus).sort().flatMap((folder) => {
    const from = new URL(`${folder}/${file}.native.json`, corpus);
    return existsSync(from) ? [{ name: folder, natives: (JSON.parse(readFileSync(from, "utf8")) as unknown[]).map((one) => (file === "pi" ? (one as Raw)["event"] : one)) }] : [];
  });
}

/** An object in a native that an entry means, with the way to it. */
export interface Unit {
  index: number;
  path: string[];
  value: Raw;
}
/**
 * Where a run holds what an entry's `native` names: the nearest object whose kind is that word, by the members that
 * `kinds` names. Two words with a slash are two such members of one object, in order. A name from the framework's types
 * (`<Part>`) can't be found this way, so such an entry needs a sample, and its unit is the object with the mark in it.
 */
export function unitsOf(natives: readonly unknown[], entry: { native: string; within?: string }, kinds: readonly Kind[]): Unit[] {
  const wordsOf = (value: Raw): string[] => kinds.flatMap((kind) => (kind.byMemberName ? (kind.known ?? []).filter((name) => Object.hasOwn(value, name)) : [kind.member, kind.orMember].flatMap((path) => (path === undefined ? [] : valuesAt(value, path)))).filter((word): word is string => typeof word === "string"));
  const isMeant = (value: Raw, around: readonly string[]): boolean => {
    if (entry.within !== undefined && !around.includes(entry.within)) return false;
    if (entry.native.startsWith("<")) return Object.values(value).some((one) => typeof one === "object" && one !== null && "$plant" in one);
    const [first = "", ...more] = entry.native.split("/");
    if (!wordsOf(value).includes(first)) return false;
    // The second word can stand in an object that this one holds, like the role of a message in its event.
    const near = [value, ...Object.values(value)].flatMap((one) => (typeof one === "object" && one !== null && !Array.isArray(one) ? Object.values(one) : []));
    return more.every((word) => near.includes(word));
  };
  const find = (value: unknown, index: number, path: string[], around: readonly string[]): Unit[] => {
    if (typeof value !== "object" || value === null) return [];
    if (!Array.isArray(value) && isMeant(value as Raw, around)) return [{ index, path, value: value as Raw }];
    const inner = Array.isArray(value) ? around : [...around, ...wordsOf(value as Raw)];
    return Object.entries(value).flatMap(([name, one]) => find(one, index, [...path, name], inner));
  };
  return natives.flatMap((native, index) => find(native, index, [], []));
}

export type Normalizer = { push(native: never): AgEvent[]; flush(): AgEvent[] };
