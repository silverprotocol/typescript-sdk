/**
 * model-names.ts: a model's name as clients read it. Claude Code gives counts under it, so there it is a member's name; it is a
 * text all the same, and a gateway can put a key into it.
 */
import { type JsonValue, publicErrorText } from "@silverprotocol/core";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: JsonValue | undefined): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** How many are kept: the oldest goes first. */
const KEPT = 500;
function forgetOldest(kept: Map<string, unknown>): void {
  for (const name of kept.keys()) {
    if (kept.size <= KEPT) return;
    kept.delete(name);
  }
}

/** For one run: what a name with a key in it is called instead, the same in every table and in every result. A name without one
 *  stays as it is. Where two would read alike, one gets a number, so no count is lost. */
export function createModelNames(): (tables: readonly (JsonValue | undefined)[]) => (table: JsonValue) => JsonValue {
  const given = new Map<string, string>();
  const owners = new Map<string, string>();
  /** The next number for each text, so that many names that read alike don't try all numbers again. */
  const next = new Map<string, number>();
  return (tables) => {
    const names = new Set(tables.flatMap((table) => (isObject(table) ? Object.keys(table) : [])));
    const calledSo = new Map<string, string>();
    for (const name of names) {
      const read = publicErrorText(name);
      if (read === name) continue;
      const isFree = (one: string): boolean => !names.has(one) && (owners.get(one) ?? name) === name;
      let one = given.get(name) ?? read;
      while (!isFree(one)) {
        const n = next.get(read) ?? 2;
        next.set(read, n + 1);
        one = `${read} (${n})`;
      }
      given.set(name, one);
      owners.set(one, name);
      calledSo.set(name, one);
    }
    forgetOldest(given);
    forgetOldest(owners);
    forgetOldest(next);
    return (table) => (isObject(table) && calledSo.size > 0 ? Object.fromEntries(Object.entries(table).map(([name, counts]) => [calledSo.get(name) ?? name, counts])) : table);
  };
}
