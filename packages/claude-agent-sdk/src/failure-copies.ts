/**
 * failure-copies.ts: a failure's own words, met again. Where a client reads a fixed text in their place, a word-for-word copy
 * of them doesn't go out in what the package passes on unread either: a tool's `_meta`, a frame, or the facts beside a message or a run.
 */
import { type AgEvent, publicErrorText, REQUEST_FAILED, TOOL_FAILED } from "@silverprotocol/core";

const isObject = (v: unknown): v is object => typeof v === "object" && v !== null && !Array.isArray(v);

/** How many texts are kept, and how much of them in all: the oldest goes first. */
const TEXTS = 64;
const CHARACTERS = 1_000_000;
/** What a code or a state looks like: an app reads it, and it tells nothing of a request. An address, a path, a name with its
 *  value or a known form of a key is none, though it can be one word too. */
const LOOKS_LIKE_A_CODE = /^[A-Za-z0-9_-]{1,24}$/;
const isCode = (text: string): boolean => LOOKS_LIKE_A_CODE.test(text) && publicErrorText(text) === text;
/** What of an event is passed on unread. */
const BAGS = ["_meta", "metadata", "messageMetadata", "providerMetadata"] as const;
/** What the package itself says in an event of its own, and the codes that stand in members of their own. */
const OWN: ReadonlySet<string> = new Set(["type", "seq", "kind", "unit", "reason", "name", "stopReason", "terminalReason", "apiErrorCode"]);

export interface FailureCopies {
  /** A text that a fixed one has replaced. */
  note(text: string): void;
  /** The events without copies; the same object where there is none. */
  without(events: AgEvent[]): AgEvent[];
}

export function createFailureCopies(): FailureCopies {
  const known = new Set<string>();
  let size = 0;
  const forget = (text: string): void => {
    if (known.delete(text)) size -= text.length;
  };
  const add = (text: string): void => {
    if (isCode(text) || text.trim() === "" || text.length > CHARACTERS) return;
    forget(text);
    known.add(text);
    size += text.length;
    for (const oldest of known) {
      if (known.size <= TEXTS && size <= CHARACTERS) break;
      forget(oldest);
    }
  };

  /** `v` with the fixed text in place of each copy, at any depth; `v` itself where there is none. */
  function read(v: unknown, fixed: string): unknown {
    if (typeof v === "string") return known.has(v) ? fixed : v;
    if (Array.isArray(v)) {
      const out: unknown[] = v.map((x: unknown) => read(x, fixed));
      return out.some((x, i) => x !== v[i]) ? out : v;
    }
    if (!isObject(v)) return v;
    const out = Object.entries(v).map(([k, x]: [string, unknown]) => [k, x, read(x, fixed)] as const);
    return out.some(([, x, next]) => next !== x) ? Object.fromEntries(out.map(([k, , next]) => [k, next])) : v;
  }
  /** `o` with some of its members read. */
  function readIn<T extends object>(o: T, names: readonly string[], fixed: string): T {
    const changes = names.flatMap((name): [string, unknown][] => {
      const v: unknown = Reflect.get(o, name);
      const next = read(v, fixed);
      return next !== v ? [[name, next]] : [];
    });
    return changes.length > 0 ? Object.assign({}, o, Object.fromEntries(changes)) : o;
  }

  function without(event: AgEvent): AgEvent {
    const fixed = event.type === "tool.done" ? TOOL_FAILED : REQUEST_FAILED;
    if (event.type.startsWith("ext.")) return readIn(event, Object.keys(event).filter((k) => !OWN.has(k)), fixed);
    const told = readIn(event, BAGS, fixed);
    const block: unknown = Reflect.get(event, "block");
    if (event.type !== "content.block" || !isObject(block)) return told;
    const next = readIn(block, Reflect.get(block, "type") === "provider-raw" ? ["_meta", "raw"] : ["_meta"], fixed);
    return next !== block ? Object.assign({}, told, { block: next }) : told;
  }

  return {
    note(text) {
      add(text);
      // What is passed on has lost known forms of keys before.
      const read = publicErrorText(text);
      if (read !== text) add(read);
    },
    without: (events) => (known.size === 0 ? events : events.map(without)),
  };
}
