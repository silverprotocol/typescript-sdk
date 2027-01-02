/**
 * The words of a failure can stand a second time in something that this package passes on without reading it, for example
 * in the metadata of a later reply. They are replaced there too, or the fixed text at the failure would be of no use.
 */
import { INVALID_REQUEST_TEXT, publicData, publicErrorCode, publicErrorText, type ReadLimit, REQUEST_FAILED, type AgEvent, type JsonValue } from "@silverprotocol/core";

type Obj = { [k: string]: JsonValue };
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** How many texts of failures are kept, for a run that never ends. */
const MOST = 1_000;

/** Whether the words of a failure are looked for elsewhere. A short word in the form of a code, such as `failed` or
 *  `ECONNREFUSED`, names nothing, and equal ones stand in many places by chance. */
export const makesCopies = (text: string): boolean => text !== "" && !(/^[A-Za-z0-9_-]{1,24}$/.test(text) && publicErrorCode(text) === text);

/** A text of a failure as it may go out. A `data:` address can hold a file, which stays. `limit`: how much of such ones may be read. */
export const failureWords = (text: string, limit?: ReadLimit): string =>
  /^\s*data:/i.test(text) ? publicData(text, limit === undefined ? {} : { limit }) : publicErrorText(text);

/** The words of the failures so far, as they came and as they can go out: without known forms of keys. */
export class FailureTexts {
  /** The words as they came, and without keys where somebody asked. */
  readonly #texts = new Map<string, string | undefined>();

  add(text: unknown): void {
    if (typeof text !== "string" || !makesCopies(text)) return;
    if (text !== "[removed]" && !this.#texts.has(text)) this.#texts.set(text, undefined);
    for (const oldest of this.#texts.keys()) {
      if (this.#texts.size <= MOST) break;
      this.#texts.delete(oldest);
    }
  }

  /** Whether `v` is the words of a failure. Reading them takes time, so they are read only for a text that a reading can have made. */
  #has(v: string): boolean {
    if (this.#texts.has(v)) return true;
    if (v === "[removed]" || !(v.includes("[removed]") || v === INVALID_REQUEST_TEXT)) return false;
    for (const [text, read] of this.#texts) {
      const cleaned = read ?? failureWords(text);
      if (read === undefined) this.#texts.set(text, cleaned);
      if (cleaned === v) return true;
    }
    return false;
  }

  /** The events without copies. `seals`: whether a member holds what a provider sealed and needs back as it is. */
  outOf(events: AgEvent[], seals: (name: string, v: string) => boolean, own: string): AgEvent[] {
    if (this.#texts.size === 0) return events;
    const clean = (v: JsonValue, name = ""): JsonValue => {
      if (typeof v === "string") return this.#has(v) && name !== "rawStopReason" && !seals(name, v) ? REQUEST_FAILED : v;
      if (Array.isArray(v)) return v.map((x) => clean(x, name));
      return isObj(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x, k)])) : v;
    };
    return events.map((event) => {
      const e = event as unknown as Obj;
      const { type, block, _meta: meta } = e;
      const out: Obj = { ...e };
      for (const k of ["native", "metadata", "providerMetadata"]) if (e[k] !== undefined) out[k] = clean(e[k]);
      // Only what this package writes there: the rest is the app's own.
      if (isObj(meta) && meta[own] !== undefined) out["_meta"] = { ...meta, [own]: clean(meta[own]) };
      if (type === "content.block" && isObj(block) && block["raw"] !== undefined) out["block"] = { ...block, raw: clean(block["raw"]) };
      return out as unknown as AgEvent;
    });
  }
}
