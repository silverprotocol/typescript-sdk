/**
 * omitted.ts: what a reader left out of an event, beside the event (SPEC §0.2
 * Records in an event), and how long a fold remembers it (§5.0 INV-SEQ).
 */
import type { AgBlock, AgEvent, JsonValue } from "./agjson.js";
import type { AgRecordReport } from "./record.js";

const OMITTED = new WeakMap<object, readonly AgRecordReport[]>();
export const setOmitted = (event: AgEvent, omitted: readonly AgRecordReport[]): void => void OMITTED.set(event, omitted);

/**
 * What {@link ingestAgEvent} left out of an event because this version can't
 * read it: the place in the event as received (`["messages", 0, "content", 1]`)
 * and the verbatim value. Empty for an event it returned whole.
 *
 * It belongs to this very object: a copy of the event, or its JSON, knows
 * nothing of it. Putting each value back at its place, in this order, gives the
 * arrays as received. Live only: don't store it, and don't send the event on in
 * place of the one received.
 */
export function omittedFrom(event: AgEvent): readonly AgRecordReport[] {
  return OMITTED.get(event) ?? [];
}

type Snapshot = "messages.snapshot" | "state.snapshot";
const UNREAD = new WeakMap<object, Snapshot>();
/** `event` stands in for a snapshot that the reader could not read. */
export const setUnread = (event: AgEvent, type: string): void => {
  if (type === "messages.snapshot" || type === "state.snapshot") UNREAD.set(event, type);
};

/**
 * The kind of snapshot that {@link ingestAgEvent} could not read, if `event` stands in for one. The fold then goes on
 * waiting for another. As with {@link omittedFrom}, it belongs to this very object: give it to {@link Reducer.push} for
 * an event that was read in another process. What an event says of itself counts for nothing here.
 *
 * @beta
 */
export function unreadSnapshot(event: AgEvent): Snapshot | undefined {
  return UNREAD.get(event);
}

/**
 * A place from which the fold lacks something, because the reader's version
 * can't read it. It names where, and never holds the value.
 *
 * @beta
 */
export interface AgOmission {
  /** The place in the event as received. */
  path: readonly (string | number)[];
  /** The `type` of what is missing, where it has one. */
  type?: string;
  /** The message it lies in, or that is missing itself, with its turn. */
  messageId?: string;
  turnId?: string;
  /** The tool result it lies in; of one inside another, the outer one. `path` says where in it. */
  toolCallId?: string;
  artifactId?: string;
  /** Of a memory record that is missing itself. An absent `key` is the scope's default one. */
  scope?: string;
  key?: string;
}

type Members = { readonly [k: string]: JsonValue };
const isObject = (v: unknown): v is Members => typeof v === "object" && v !== null && !Array.isArray(v);
const words = (v: JsonValue, names: readonly string[]): { [k: string]: string } => {
  const out: { [k: string]: string } = {};
  for (const name of names) {
    const word = isObject(v) ? v[name] : undefined;
    if (typeof word === "string") out[name] = word;
  }
  return out;
};

/** An entry with the call whose result the event landed, and whether the record itself is missing. */
interface Entry {
  readonly shown: AgOmission;
  readonly call?: string;
  readonly whole: boolean;
}

/** One entry for each report: the keys of the records it lies in, read from what was kept of `event`. */
function entriesOf(event: AgEvent, reports: readonly AgRecordReport[], landedIn: string | undefined): Entry[] {
  const at = (path: readonly (string | number)[]): string => JSON.stringify(path);
  const before = new Map<string, number[]>(); // the places missing in each list
  for (const { path } of reports) {
    const list = at(path.slice(0, -1));
    before.set(list, [...(before.get(list) ?? []), Number(path.at(-1))]);
  }
  return reports.map(({ path, raw, ignoredType }): Entry => {
    const type = ignoredType !== undefined ? { type: ignoredType } : {};
    if (path.length === 2 && path[0] === "messages") {
      const { id, turnId } = words(raw, ["id", "turnId"]);
      return { shown: { path, ...(id !== undefined ? { messageId: id } : {}), ...(turnId !== undefined ? { turnId } : {}) }, whole: true };
    }
    if (path.length === 2 && path[0] === "memory") return { shown: { path, ...words(raw, ["scope", "key"]) }, whole: true };
    const keys: Omit<AgOmission, "path"> = {};
    const call = event.type === "tool.done" ? (event as { toolCallId: string }).toolCallId : undefined;
    if (call !== undefined) keys.toolCallId = call;
    if (call !== undefined && landedIn !== undefined) keys.messageId = landedIn;
    let node: unknown = event;
    for (let i = 0; i + 2 < path.length; i += 2) {
      const list = path.slice(0, i + 1);
      const place = Number(path[i + 1]);
      const missing = (before.get(at(list)) ?? []).filter((one) => one < place).length;
      node = (node as Record<string, unknown[]>)[path[i]!]?.[place - missing];
      if (!isObject(node)) break;
      if (path[i] === "messages") Object.assign(keys, { messageId: node["id"] }, words(node, ["turnId"]));
      else if (path[i] === "artifacts") Object.assign(keys, words(node, ["artifactId"]));
      else if ((node as unknown as AgBlock).type === "tool-result" && keys.toolCallId === undefined) Object.assign(keys, words(node, ["toolCallId"]));
    }
    return { shown: { path, ...type, ...keys }, ...(call !== undefined ? { call } : {}), whole: false };
  });
}

/** What the fold did with an event, for {@link Omissions.after}. */
export interface Folded {
  /** The messages that a `message.remove` took away, with their ids. */
  removed?: readonly string[];
  /** The message in which a `tool.done` landed its result. */
  landedIn?: string;
  /** Whether that result took the place of one that was kept open. */
  replaced?: boolean;
}

/** The places from which a fold lacks something. An entry goes when a later event opens, replaces or removes its record. */
export class Omissions {
  #entries: Entry[] = [];

  get size(): number {
    return this.#entries.length;
  }

  list(): AgOmission[] {
    return this.#entries.map(({ shown }) => ({ ...shown, path: [...shown.path] }));
  }

  /** `ev` was folded without `reports`. */
  after(ev: AgEvent, reports: readonly AgRecordReport[], { removed = [], landedIn, replaced }: Folded): void {
    const drop = (goes: (entry: Entry) => boolean): void => {
      this.#entries = this.#entries.filter((entry) => !goes(entry));
    };
    const wholeMessage = ({ whole, shown }: Entry): boolean => whole && shown.path[0] === "messages";
    switch (ev.type) {
      case "messages.snapshot":
        drop(({ shown: { path } }) => (path[0] === "memory" ? ev.memory !== undefined : path[0] === "artifacts" ? ev.artifacts !== undefined : true));
        break;
      case "tool.done":
        // Only what the earlier events of this result entered. What a snapshot lacked, it still lacks.
        if (replaced === true) drop(({ call, shown }) => call === ev.toolCallId && shown.messageId === landedIn);
        drop((entry) => wholeMessage(entry) && landedIn !== undefined && entry.shown.messageId === landedIn);
        break;
      case "message.start":
        drop((entry) => wholeMessage(entry) && entry.shown.messageId === ev.id);
        break;
      case "message.remove":
        drop((entry) => entry.shown.messageId !== undefined && (entry.shown.messageId === ev.id || removed.includes(entry.shown.messageId)));
        if (ev.id === "*") drop((entry) => wholeMessage(entry) && entry.shown.turnId !== undefined && entry.shown.turnId === ev.turnId);
        break;
      case "artifact.start":
        drop(({ shown }) => shown.artifactId === ev.artifactId);
        break;
      case "memory.write":
        if (ev.value !== undefined) drop(({ whole, shown }) => whole && shown.scope === ev.scope && (shown.key ?? "") === (ev.key ?? ""));
        break;
      default:
        break;
    }
    if (reports.length > 0) for (const entry of entriesOf(ev, reports, landedIn)) this.#entries.push(entry);
  }
}
