/**
 * made-up-seals.ts: what a provider sealed or signed (OpenAI's encrypted reasoning, Anthropic's and Google's signatures) comes
 * from a run on our own account, and no test needs what is in it. A new recording holds made-up values in their place: as
 * long as the real ones, of the same letters, and decoded they say what they are. See FIXTURES.md.
 */
import type { JsonValue } from "@silverprotocol/core";

/** From this day on. The older recordings stay as they are. */
export const MADE_UP_SINCE = "2026-12-29T12:00:00Z";
export const MADE_UP_NOTE = "The provider's sealed values are made up: each has the length and the letters of the one that came, and says so when it is decoded. Everything else is as it came.";

const NAMES = /^(?:(?:thought_?|thinking|text)?signature|(?:reasoning_?)?encrypted(?:_|[A-Z]).*)$/i;
const SAYS = "MADE-UP-SIGNATURE";
/** One run of base64 letters, long enough to be a seal. An id or a word is none. */
const looksSealed = (v: string): boolean => v.length >= 60 && /^[\w+/-]+={0,2}$/.test(v);
export const isMadeUp = (v: string): boolean => Buffer.from(v, "base64").toString("latin1").includes(SAYS);

/** Every sealed value of a recording, also one in a saved state that is a text of JSON. */
export function sealsIn(v: JsonValue, name = "", type = ""): string[] {
  if (typeof v === "string") {
    if ((NAMES.test(name) || (name === "value" && type === "reasoning.opaque") || (name === "data" && /redacted|encrypted/.test(type))) && looksSealed(v)) return [v];
    if (!/^\s*[[{]/.test(v)) return [];
    try {
      return sealsIn(JSON.parse(v) as JsonValue, name, type);
    } catch {
      return [];
    }
  }
  if (Array.isArray(v)) return v.flatMap((one) => sealsIn(one, name, type));
  if (typeof v !== "object" || v === null) return [];
  const own = typeof v["type"] === "string" ? v["type"] : "";
  return Object.entries(v).flatMap(([k, one]) => sealsIn(one, k, own));
}

function madeUp(old: string, n: number): string {
  const end = old.length - old.replace(/=+$/, "").length;
  const letters = old.length - end;
  const text = `${SAYS} ${n} `.repeat(Math.ceil(old.length / 16) + 1);
  const made = Buffer.from(text, "latin1").toString(/[-_]/.test(old) ? "base64url" : "base64").slice(0, letters);
  return made + "=".repeat(end);
}

/** The files of ONE recording, or of all the runs of one conversation: a value that comes again is the same one again. */
export function withMadeUpSeals(files: readonly string[]): string[] {
  const real = [...new Set(files.flatMap((file) => sealsIn(JSON.parse(file) as JsonValue)))].filter((v) => !isMadeUp(v)).sort((a, b) => b.length - a.length);
  const out = files.map((file) => real.reduce((text, v, i) => text.replaceAll(v, madeUp(v, i + 1)), file));
  const left = out.flatMap((file) => sealsIn(JSON.parse(file) as JsonValue)).filter((v) => !isMadeUp(v));
  if (left.length > 0) throw new Error(`${left.length} sealed values are still there`);
  return out;
}
