/**
 * input-report.ts: a server's word on how the inputs of a thread stand, pushed into a normalizer so that it gets its place
 * and its number in the stream (SPEC §8.0, host obligation 13).
 */
import { AgInputStanding } from "./agjson.js";
import { HOST_INPUT_REPORT } from "./host-names.js";

/** What was left out of a report: whether anything was, and the name of the first member. */
export type InputReport = { readonly inputs: AgInputStanding[]; readonly unknown?: { readonly name: string } };

const STANDING = AgInputStanding.shape;
/** The members of an entry, and of the entries of its two lists. */
const KNOWN: { readonly [list: string]: ReadonlySet<string> } = {
  running: new Set(Object.keys(STANDING.running.unwrap().element.shape)),
  asks: new Set(Object.keys(STANDING.asks.unwrap().element.shape)),
};

/** `undefined`: `native` is no such report. `"malformed"`: it is one that nobody can use. Never throws. */
export function readInputReport(native: unknown): InputReport | "malformed" | undefined {
  try {
    if (typeof native !== "object" || native === null || (native as { type?: unknown }).type !== HOST_INPUT_REPORT) return undefined;
  } catch {
    return undefined; // an object that throws when it is read: the package says so
  }
  try {
    const { inputs } = native as { inputs?: unknown };
    if (!Array.isArray(inputs)) return "malformed";
    let unknown: { name: string } | undefined;
    const look = (entry: object, known: (name: string) => boolean): void => {
      unknown ??= Object.keys(entry).flatMap((name) => (known(name) ? [] : [{ name }]))[0];
    };
    const read: AgInputStanding[] = [];
    for (const raw of inputs as unknown[]) {
      const one = AgInputStanding.safeParse(raw);
      if (!one.success) return "malformed";
      read.push(one.data);
      look(raw as object, (name) => Object.hasOwn(STANDING, name));
      for (const [list, names] of Object.entries(KNOWN)) for (const entry of ((raw as { [k: string]: object[] | undefined })[list] ?? [])) look(entry, (name) => names.has(name));
    }
    return { inputs: read, ...(unknown !== undefined ? { unknown } : {}) };
  } catch {
    return "malformed";
  }
}
