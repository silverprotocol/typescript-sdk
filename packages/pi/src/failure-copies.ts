/**
 * The words of a failure can stand a second time in something that this package passes on without reading it, for example
 * in the metadata of a later reply. They are replaced there too, or the fixed text at the failure would be of no use.
 */
import { publicErrorCode, publicErrorText, REQUEST_FAILED, type AgEvent, type JsonValue } from "@silverprotocol/core";

type Obj = { [k: string]: JsonValue };
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** How many texts of failures are kept, for a run that never ends. */
const MOST = 1_000;

/** Whether the words of a failure are looked for elsewhere. A short word in the form of a code, such as `failed` or
 *  `ECONNREFUSED`, names nothing, and equal ones stand in many places by chance. */
export const makesCopies = (text: string): boolean => text !== "" && !(/^[A-Za-z0-9_-]{1,24}$/.test(text) && publicErrorCode(text) === text);

/** The words of the failures so far, as they came and as they can go out: without known forms of keys. */
export class FailureTexts {
  readonly #texts = new Set<string>();

  add(text: unknown): void {
    if (typeof text !== "string" || !makesCopies(text)) return;
    for (const one of [text, publicErrorText(text)]) if (one !== "[removed]") this.#texts.add(one);
    for (const oldest of this.#texts) {
      if (this.#texts.size <= MOST) break;
      this.#texts.delete(oldest);
    }
  }

  /** The events without copies. `seals`: whether a member holds what a provider sealed and needs back as it is. */
  outOf(events: AgEvent[], seals: (name: string, v: string) => boolean, own: string): AgEvent[] {
    if (this.#texts.size === 0) return events;
    const clean = (v: JsonValue, name = ""): JsonValue => {
      if (typeof v === "string") return this.#texts.has(v) && name !== "rawStopReason" && !seals(name, v) ? REQUEST_FAILED : v;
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
