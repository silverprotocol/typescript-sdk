/**
 * What a long run keeps in memory. {@link RecentSet} and {@link RecentMap} hold the ids that tell an
 * event that comes late or twice from a new one: an id that is older than so many others is forgotten,
 * and an event that brings it again is read as new. Never for a call's id or a question's: those decide
 * what an answer is for.
 *
 * {@link rememberNative}: what core keeps of each event of the SDK, to rebuild a normalizer's state after an event that can't be
 * read. A rebuild drops what it sends, so an event needs only the members that a later one is read
 * against. The rest of a run would otherwise stay in memory until its end.
 */
import type { JsonValue } from "@silverprotocol/core";

/** Far more than one reply has. */
const RECENT = 1000;

export class RecentMap<K, V> extends Map<K, V> {
  override set(key: K, value: V): this {
    this.delete(key);
    super.set(key, value);
    if (this.size > RECENT) for (const oldest of this.keys()) return this.delete(oldest), this;
    return this;
  }
}

export class RecentSet<K> extends Set<K> {
  override add(key: K): this {
    this.delete(key);
    super.add(key);
    if (this.size > RECENT) for (const oldest of this.keys()) return this.delete(oldest), this;
    return this;
  }
}

type Rec = { readonly [k: string]: JsonValue };
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

/** What the API repeats of the request in each of its response events. (The encrypted part of a reasoning
 *  item has to stay: it can be sent with a later event.) */
const REPEATED: ReadonlySet<string> = new Set(["instructions", "tools"]);
/** Shorter strings stay: a kind, a status or an id. */
const LONG = 200;

function without(v: JsonValue, long: boolean): JsonValue {
  if (typeof v === "string") return long && v.length > LONG ? "" : v;
  if (Array.isArray(v)) return v.map((x) => without(x, long));
  if (!isRec(v)) return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, REPEATED.has(k) ? (Array.isArray(x) ? [] : "") : without(x, long)]));
}

/** No later event is compared with the text or the data of a tool's result. */
export function rememberNative(native: unknown): unknown {
  if (!isRec(native)) return native;
  if (native["type"] === "raw_model_stream_event" && isRec(native["data"])) return { ...native, data: without(native["data"], false) };
  const item = native["item"];
  if (native["type"] !== "run_item_stream_event" || !isRec(item) || !isRec(item["rawItem"])) return native;
  if (native["name"] !== "tool_output") return { ...native, item: { ...item, rawItem: without(item["rawItem"], false) } };
  const rawItem = Object.fromEntries(Object.entries(item["rawItem"]).map(([k, x]) => [k, k === "callId" || k === "id" ? x : without(x, true)]));
  return { ...native, item: { ...Object.fromEntries(Object.entries(item).map(([k, x]) => [k, without(x, true)])), rawItem } };
}
