/**
 * ask-id.ts: the id of a question for an approval, for a package whose framework gives none that is its own.
 *
 * A framework can use the id of a call again, in another pause or for another action. So the question's id also has a mark of
 * the pause it stands in and of what is asked. A package makes the id in two places, for the events and for the answers, and
 * both use this function.
 */
import type { JsonValue } from "./agjson.js";

/**
 * What a question for an approval is about, for {@link approvalAskId}. Give only what the client is sent: whoever has the id
 * can try values against it.
 *
 * @beta
 */
export interface AskedAction {
  /** What the framework or the provider calls the pause, or what it stands in. `""` if it has no name for it. */
  readonly pause: string;
  readonly toolName: string;
  /** As the event has them. */
  readonly arguments: JsonValue;
}

/**
 * The id of the question for the call `callId`: `approval_<callId>@<mark>`. The same pause and action give the same id, also
 * after a restart; another pause or another action gives another one. Nothing can be read back from it: compare it as a whole.
 *
 * The mark is the first 32 hex characters of SHA-256 over the JSON of `[pause, toolName, arguments]`, written by RFC 8785: the
 * members sorted, without blanks. Half of a character pair, which that text refuses, is written as `JSON.stringify` does. In
 * `arguments`, an object or a list deeper than 900 levels counts as `"[MaxDepth]"`: an event is cut soon after that, and the mark
 * is never made from more than the client is sent. So two actions that differ only there have the same id in one pause.
 *
 * @beta
 */
export function approvalAskId(callId: string, { pause, toolName, arguments: input }: AskedAction): string {
  return `approval_${callId}@${sha256(new TextEncoder().encode(`[${JSON.stringify(pause)},${JSON.stringify(toolName)},${sortedJson(input, LEVELS)}]`)).slice(0, 32)}`;
}

/** How deep `arguments` are read. Core cuts a native at 1,000 levels from its start, and the arguments begin some levels in. */
const LEVELS = 900;

/** The JSON of `value` by RFC 8785, without an own `__proto__`. What lies deeper than `levels` is `"[MaxDepth]"`. Not recursive,
 *  so no depth overflows the stack. */
export function sortedJson(value: JsonValue, levels = Infinity): string {
  const out: string[] = [];
  /** What is still to write, the next one last: a text as it is, or a value. */
  const pending: (string | { readonly value: JsonValue; readonly level: number })[] = [{ value, level: 1 }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (typeof next === "string") {
      out.push(next);
      continue;
    }
    const { value: v, level } = next;
    if (typeof v !== "object" || v === null) {
      out.push(JSON.stringify(v) ?? "null");
      continue;
    }
    if (level > levels) {
      out.push('"[MaxDepth]"');
      continue;
    }
    const isList = Array.isArray(v);
    const parts: typeof pending = [isList ? "[" : "{"];
    const add = (name: string, one: JsonValue): void => {
      const before = parts.length > 1 ? "," : "";
      parts.push(`${before}${name}`, { value: one, level: level + 1 });
    };
    if (isList) for (const one of v) add("", one);
    else for (const name of Object.keys(v).sort()) if (name !== "__proto__" && v[name] !== undefined) add(`${JSON.stringify(name)}:`, v[name]);
    parts.push(isList ? "]" : "}");
    for (let i = parts.length - 1; i >= 0; i--) pending.push(parts[i]!);
  }
  return out.join("");
}

/** The first 32 bits of the fractional parts of the cube roots of the first 64 primes (FIPS 180-4). */
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** SHA-256 (FIPS 180-4) in hex. Our own, as the browser's answers only later, and an event can't wait. */
export function sha256(data: Uint8Array): string {
  // The data, one bit, and its length in the last eight bytes of a whole block.
  const whole = new Uint8Array((((data.length + 8) >>> 6) + 1) << 6);
  whole.set(data);
  whole[data.length] = 0x80;
  const view = new DataView(whole.buffer);
  view.setUint32(whole.length - 8, Math.floor(data.length / 0x20000000));
  view.setUint32(whole.length - 4, data.length << 3);
  const state = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const turned = (x: number, by: number): number => (x >>> by) | (x << (32 - by));
  for (let at = 0; at < whole.length; at += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(at + i * 4);
    for (let i = 16; i < 64; i++) {
      const [x, y] = [w[i - 15]!, w[i - 2]!];
      w[i] = w[i - 16]! + (turned(x, 7) ^ turned(x, 18) ^ (x >>> 3)) + w[i - 7]! + (turned(y, 17) ^ turned(y, 19) ^ (y >>> 10));
    }
    let [a, b, c, d, e, f, g, h] = state as unknown as [number, number, number, number, number, number, number, number];
    for (let i = 0; i < 64; i++) {
      const one = (h + (turned(e, 6) ^ turned(e, 11) ^ turned(e, 25)) + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) | 0;
      const two = ((turned(a, 2) ^ turned(a, 13) ^ turned(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      [h, g, f, e, d, c, b, a] = [g, f, e, (d + one) | 0, c, b, a, (one + two) | 0];
    }
    [a, b, c, d, e, f, g, h].forEach((x, i) => (state[i] = state[i]! + x));
  }
  return [...state].map((x) => x.toString(16).padStart(8, "0")).join("");
}
