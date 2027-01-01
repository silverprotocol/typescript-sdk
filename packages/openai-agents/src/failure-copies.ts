/**
 * A failure's own words, met again (SPEC §8.0 item 54). Where a client reads a fixed text in their place, a string that equals
 * them doesn't go out either in what this package passes on without reading it: in the same event, or in a later one of the run.
 */
import { type AgEvent, type JsonValue, publicErrorText, REQUEST_FAILED, TOOL_FAILED } from "@silverprotocol/core";
import { cleanOnce } from "./clean-once.js";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** How many texts are kept, and how much of them in all: the oldest goes first. */
const TEXTS = 1000;
const CHARACTERS = 4_000_000;
/** The form of a code or a state, which an app can read: such a text makes no copies, unless it is a known form of a key. */
const CODE = /^[A-Za-z0-9_-]{1,24}$/;
const makesCopies = (text: string): boolean => text !== "" && text !== REQUEST_FAILED && text !== TOOL_FAILED && !(CODE.test(text) && publicErrorText(text) === text);
/** The SDK puts a sentence of its own before what the app's tool threw: `… Error: Error: <what it threw>`. */
const THROWN = /\. (?:Error: (?:([A-Za-z]*Error): )?)([^]+)$/;

/** The texts in whose place a fixed one went out. */
export class ReplacedTexts {
  /** A text without known forms of keys. Every event of a run asks here, and a long text is cleaned once. */
  readonly clean = cleanOnce(publicErrorText);
  readonly #known = new Set<string>();
  #size = 0;
  get size(): number {
    return this.#known.size;
  }
  has(text: string): boolean {
    return this.#known.has(text);
  }
  /** Keeps `text`, and as it is without known forms of keys: what is passed on can have lost them before. */
  add(text: string): void {
    for (const one of [text, this.clean(text)]) this.#keep(one);
  }
  /** The same for a sentence of the SDK's, with what the tool threw in it. */
  addSentence(text: string): void {
    this.add(text);
    const [, name, thrown] = THROWN.exec(text) ?? [];
    if (thrown === undefined) return;
    this.add(thrown);
    if (name !== undefined) this.add(`${name}: ${thrown}`);
  }
  #keep(text: string): void {
    if (!makesCopies(text) || text.length > CHARACTERS) return;
    this.#forget(text);
    this.#known.add(text);
    this.#size += text.length;
    for (const oldest of this.#known) {
      if (this.#known.size <= TEXTS && this.#size <= CHARACTERS) break;
      this.#forget(oldest);
    }
  }
  #forget(text: string): void {
    if (this.#known.delete(text)) this.#size -= text.length;
  }
}

/** What an event, a block, a question or a citation has beside what is read of it. */
const BAGS: ReadonlySet<string> = new Set(["providerMetadata", "_meta", "metadata", "messageMetadata"]);
/** Where an event has an object with such members. */
const HOLDERS: ReadonlySet<string> = new Set(["content", "block", "outcome", "asks", "citations", "source"]);
/** What this package says itself in an event of its own, and the ids in it. */
const OWN: ReadonlySet<string> = new Set(["type", "seq", "unit", "reason", "name", "partType", "toolCallId", "forTurnId", "itemId"]);
/** Events with what the model wrote. */
const OF_THE_MODEL: ReadonlySet<string> = new Set(["ext.openai.late-message", "ext.openai.late-reasoning"]);

/** The event without copies of the texts; the same object where there is none. */
export function withoutCopies(event: AgEvent, said: ReplacedTexts): AgEvent {
  if (said.size === 0 || OF_THE_MODEL.has(event.type)) return event;
  /** Every string in `v`. */
  const clean = (v: JsonValue): JsonValue => {
    if (typeof v === "string") return said.has(v) ? REQUEST_FAILED : v;
    if (Array.isArray(v)) return same(v, v.map(clean));
    return isObject(v) ? members(v, () => clean) : v;
  };
  /** Only what stands in a bag. */
  const holder = (v: JsonValue): JsonValue => {
    if (Array.isArray(v)) return same(v, v.map(holder));
    return isObject(v) ? members(v, (name) => (BAGS.has(name) || (name === "raw" && v["type"] === "provider-raw") ? clean : HOLDERS.has(name) ? holder : undefined)) : v;
  };
  const own = event as unknown as Json;
  // What a tool gave is the tool's: only what stands beside it can hold a copy.
  const late = (v: JsonValue): JsonValue => (isObject(v) ? members(v, (name) => (name === "output" ? undefined : clean)) : v);
  if (event.type.startsWith("ext.")) return members(own, (name) => (OWN.has(name) ? undefined : name === "result" && event.type === "ext.openai.dropped-call" ? late : clean)) as unknown as AgEvent;
  if (event.type === "tool.done") return members(own, (name) => (BAGS.has(name) ? clean : undefined)) as unknown as AgEvent;
  return holder(own) as unknown as AgEvent;
}

const same = (was: readonly JsonValue[], now: JsonValue[]): JsonValue => (now.some((x, i) => x !== was[i]) ? now : (was as JsonValue[]));
/** `v` with the members that `how` names read by it. */
function members(v: Json, how: (name: string) => ((v: JsonValue) => JsonValue) | undefined): JsonValue {
  let out: { [k: string]: JsonValue } | undefined;
  for (const name in v) {
    const was = v[name];
    const now = was === undefined ? undefined : how(name)?.(was);
    if (now !== undefined && now !== was) (out ??= { ...v })[name] = now;
  }
  return out ?? (v as JsonValue);
}
