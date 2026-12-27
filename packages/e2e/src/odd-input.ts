/**
 * odd-input.ts: values no framework should send, put in every place of the
 * events a framework does send. One list for every framework package, so that
 * all of them are held to the same rule: push() and flush() never throw
 * (SPEC §8.0), whatever comes in.
 */
import { ingestAgEvent, ingestAgEvents, NORMALIZER_ERROR_MESSAGE, Reducer, type AgEvent, type JsonValue, type Normalizer } from "@silverprotocol/core";

/** Text in the errors the odd values throw. It must never reach an event. */
const PRIVATE_TEXT = "ODD_INPUT_PRIVATE_TEXT";

function throwing(): never {
  throw new Error(PRIVATE_TEXT);
}

function cycle(): object {
  const o: { self?: object } = {};
  o.self = o;
  return o;
}

function nested(levels: number): object {
  let o: object = {};
  for (let i = 0; i < levels; i++) o = { a: o };
  return o;
}

function revoked(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

/** How a JavaScript engine or zod words an error. No event this package or its framework writes says that. */
const ERROR_WORDING = /Cannot (?:read|set|convert|destructure|perform|mix)|is not (?:a function|iterable|defined|an object|a constructor)|invalid_type|Invalid input|call stack|unreadable/;

/** What the guard says of a failure besides its fixed text: the class of what was thrown, and nothing of what it said. */
function tellsOfError(event: AgEvent): boolean {
  if (event.type !== "error" && event.type !== "turn.error") return false;
  const { message, code } = event;
  if (message === NORMALIZER_ERROR_MESSAGE) return typeof code !== "string" || !/^\w+$/.test(code);
  return ERROR_WORDING.test(JSON.stringify([message, code]));
}

/** By name, so that a failure says which one it was. */
export const ODD_VALUES: Readonly<Record<string, unknown>> = {
  undefined: undefined,
  null: null,
  number: 1,
  NaN: Number.NaN,
  Infinity: Number.POSITIVE_INFINITY,
  string: "x",
  "empty string": "",
  "lone surrogate": "\ud800",
  boolean: true,
  bigint: 10n,
  symbol: Symbol("s"),
  function: () => 1,
  "empty array": [],
  "array of null": [null],
  "array with holes": Array(3),
  "empty object": {},
  "object without prototype": Object.create(null),
  "own __proto__ member": JSON.parse('{"__proto__":{"a":1}}'),
  "invalid date": new Date(Number.NaN),
  map: new Map([[1, 2]]),
  bytes: new Uint8Array(3),
  error: new Error("E"),
  "error whose message throws": Object.defineProperty(new Error("E"), "message", { get: throwing }),
  "getter that throws": Object.defineProperty({}, "x", { enumerable: true, get: throwing }),
  "toJSON that throws": { toJSON: throwing },
  cycle: cycle(),
  "very deep": nested(20_000),
  "revoked proxy": revoked(),
};

type Path = readonly (string | number)[];
interface Place {
  /** What is replaced, with array positions left out: `<tool_use>.input`. */
  name: string;
  stream: readonly JsonValue[];
  index: number;
  path: Path;
}

type JsonObject = { [k: string]: JsonValue };
const isObject = (v: JsonValue): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
/** Members that tell one kind of object from another. */
const KIND = ["type", "subtype", "role"];

/** `at` is what `v` hangs on. A member that holds a person's or a tool's own data
 *  is replaced as a whole, not searched: `opaque` names those. */
function* membersOf(v: JsonValue, name: string, path: Path, opaque: ReadonlySet<string>): Generator<{ name: string; path: Path }> {
  if (Array.isArray(v)) {
    for (const [i, x] of v.entries()) {
      yield { name: `${name}[]`, path: [...path, i] };
      yield* membersOf(x, `${name}[]`, [...path, i], opaque);
    }
    return;
  }
  if (!isObject(v)) return;
  const kind = KIND.flatMap((k) => (typeof v[k] === "string" ? [v[k]] : [])).join("/");
  const own = kind === "" ? name : `${name}<${kind}>`;
  for (const [k, x] of Object.entries(v)) {
    yield { name: `${own}.${k}`, path: [...path, k] };
    if (!opaque.has(k)) yield* membersOf(x, `${own}.${k}`, [...path, k], opaque);
  }
}

const OPAQUE = new Set(["args", "input", "arguments", "structuredContent", "_meta", "tools", "modelUsage", "wire_tool_inputs"]);

/** Every kind of member in `streams`, once, and one whole event of each stream's first kind. */
function placesIn(streams: readonly (readonly JsonValue[])[]): Place[] {
  const places = new Map<string, Place>();
  for (const stream of [...streams].sort((a, b) => a.length - b.length)) {
    for (const [index, native] of stream.entries()) {
      if (index === Math.floor(stream.length / 2) && !places.has("")) places.set("", { name: "", stream, index, path: [] });
      for (const { name, path } of membersOf(native, "", [], OPAQUE)) if (!places.has(name)) places.set(name, { name, stream, index, path });
    }
  }
  return [...places.values()];
}

/** A copy of `native` with `value` at `path`. */
function withValue(native: JsonValue, path: Path, value: unknown): unknown {
  const last = path.at(-1);
  if (last === undefined) return value;
  const copy: unknown = structuredClone(native);
  let holder = copy as Record<string | number, unknown>;
  for (const k of path.slice(0, -1)) holder = holder[k] as Record<string | number, unknown>;
  if (value === undefined && !Array.isArray(holder)) delete holder[last];
  else holder[last] = value;
  return copy;
}

export interface OddInputOptions {
  create: () => Normalizer;
  /** Well-formed runs of the framework. Every kind of member in them is replaced once. */
  streams: readonly (readonly JsonValue[])[];
  /** A new reply holding `text`, pushed after each run: an odd event must not make the package deaf. */
  later: (text: string) => readonly JsonValue[];
}

export interface OddInputReport {
  places: number;
  cases: number;
  /** One line for each case that broke a rule. */
  problems: string[];
}

export function oddInputReport({ create, streams, later }: OddInputOptions): OddInputReport {
  const text = "a later reply";
  const reply = later(text);
  const problems: string[] = [];
  const places = placesIn(streams);
  let cases = 0;
  for (const { name, stream, index, path } of places) {
    for (const [kind, value] of Object.entries(ODD_VALUES)) {
      cases++;
      const say = (what: string): void => void problems.push(`${name || "the whole event"} = ${kind}: ${what}`);
      const events: AgEvent[] = [];
      let step = "push()";
      try {
        const normalizer = create();
        for (const [i, native] of stream.entries()) events.push(...normalizer.push(i === index ? withValue(native, path, value) : native));
        for (const native of reply) events.push(...normalizer.push(native));
        step = "flush()";
        events.push(...normalizer.flush());
      } catch (e) {
        say(`${step} threw a ${e instanceof Error ? e.constructor.name : typeof e}`);
        continue;
      }
      if (events.some((e, i) => e.seq !== i)) say("seq has a gap or repeats");
      let wire: string;
      try {
        wire = JSON.stringify(events);
      } catch {
        say("an event is not JSON");
        continue;
      }
      if (wire.includes(PRIVATE_TEXT) || events.some(tellsOfError)) say("an error's text is in an event");
      if (!wire.includes(text)) say("a later reply is lost");
      // As the client gets them: a value JSON has no form for (NaN) is null there.
      const unfit = (JSON.parse(wire) as JsonValue[]).find((e) => ingestAgEvent(e)?.type !== (e as { type?: JsonValue }).type);
      if (events.some((e) => e.type === "error" && e.code === "InvalidEvent")) {
        const client = new Reducer();
        for (const e of ingestAgEvents(JSON.parse(wire) as JsonValue[])) client.push(e);
        if (client.needsResync) say("what follows an event that was not sent stops a client");
      }
      if (unfit !== undefined) say(`${String((unfit as { type?: JsonValue }).type)} is not valid AgJSON`);
    }
  }
  return { places: places.length, cases, problems };
}
