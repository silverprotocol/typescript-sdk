/**
 * planted-key.ts: a marked key put into every kind of object that a framework sends, as a member nobody declared. What
 * comes out tells where a package passes on what it doesn't know without removing known forms of keys. A member that a
 * framework adds next year stands in the same places.
 *
 * What this cannot see: a place that stands in no recording, a credential that a provider sends under a name which core
 * does not know, and a sealed value whose member is not named like one.
 */
import type { AgEvent, CarryOptions, JsonValue, Normalizer } from "@silverprotocol/core";

const MARK = "Fake7739";
/** A key by its own form, inside a text, by the name of its member, and in a member of a member. */
const PLANTED: { [k: string]: JsonValue } = {
  zz_note: `denied for sk-proj-${MARK}abcdefghijklmnop1234`,
  zz_header: `Authorization: Bearer ${MARK}abcdefghijklmnop1234`,
  zz_inner: { client_secret: `${MARK}abcdefgh1`, list: [{ access_token: `${MARK}abcdefgh1` }] },
};

type JsonObject = { [k: string]: JsonValue };
const isObject = (v: JsonValue | undefined): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);

interface Place {
  /** Where the object stands, array positions left out: `<assistant>.message.content[]<text>`. */
  name: string;
  stream: readonly JsonValue[];
  index: number;
  path: readonly (string | number)[];
}

function* objectsOf(v: JsonValue, name: string, path: readonly (string | number)[]): Generator<{ name: string; path: readonly (string | number)[] }> {
  if (Array.isArray(v)) for (const [i, x] of v.entries()) yield* objectsOf(x, `${name}[]`, [...path, i]);
  if (!isObject(v)) return;
  const kind = ["type", "subtype", "role"].flatMap((k) => (typeof v[k] === "string" ? [v[k]] : [])).join("/");
  const own = kind === "" ? name : `${name}<${kind}>`;
  yield { name: own, path };
  if (path.length < 12) for (const [k, x] of Object.entries(v)) yield* objectsOf(x, `${own}.${k}`, [...path, k]);
}

export function objectPlaces(streams: readonly (readonly JsonValue[])[]): Place[] {
  const places = new Map<string, Place>();
  for (const stream of [...streams].sort((a, b) => a.length - b.length)) {
    for (const [index, native] of stream.entries()) for (const { name, path } of objectsOf(native, "", [])) if (!places.has(name)) places.set(name, { name, stream, index, path });
  }
  return [...places.values()];
}

/** The run of `place`, with `more` in its object. */
function runWith(place: Place, more: JsonObject): JsonValue[] {
  return place.stream.map((native, i) => {
    if (i !== place.index) return native;
    const copy = structuredClone(native);
    let at: JsonValue = copy;
    for (const k of place.path) at = (at as { [k: string | number]: JsonValue })[k]!;
    Object.assign(at as JsonObject, more);
    return copy;
  });
}

const eventsOf = (n: Normalizer, stream: readonly JsonValue[]): AgEvent[] => [...stream.flatMap((native) => n.push(native)), ...n.flush()];

/** Each text in an event and its place: `tool.done.structuredContent`, two members deep. */
function* textsOf(v: unknown, at: string, deep = 0): Generator<{ at: string; text: string }> {
  if (typeof v === "string") yield { at, text: v };
  else if (Array.isArray(v)) for (const x of v) yield* textsOf(x, at, deep);
  else if (typeof v === "object" && v !== null) for (const [k, x] of Object.entries(v)) yield* textsOf(x, deep < 2 ? `${at}.${k}` : at, deep + 1);
}

export interface PlantOptions {
  create: (carry?: CarryOptions) => Normalizer;
  streams: readonly (readonly JsonValue[])[];
  carry: CarryOptions;
  /** Places of the framework that hold what the app, a tool, the model or a person wrote. That goes out as it is. */
  content: readonly RegExp[];
}

/** One line for each place of the framework that lets a planted key out: `where it stood -> where it came out`. */
export function plantedKeys({ create, streams, carry, content }: PlantOptions): { places: number; names: string[]; out: string[] } {
  const places = objectPlaces(streams).filter(({ name }) => !content.some((c) => c.test(name)));
  const out = places.flatMap((place) => {
    const found = new Set<string>();
    for (const event of eventsOf(create(carry), runWith(place, PLANTED))) for (const { at, text } of textsOf(event, event.type)) if (text.includes(MARK)) found.add(at);
    return found.size === 0 ? [] : [`${place.name} -> ${[...found].sort().join(", ")}`];
  });
  return { places: places.length, names: places.map(({ name }) => name), out };
}

const PIECES = 12;
const SIZE = 300_000;
const LONG = `data:text/plain;base64,${"QUJD".repeat(SIZE / 4)}`;

/** One line for each place where twelve long texts of one event are read beyond the million characters that an event has. */
export function longPieces({ create, streams, carry, content }: PlantOptions): { places: number; read: number; beyond: string[] } {
  const more = Object.fromEntries(Array.from({ length: PIECES }, (_, i) => [`zz_long_${i}`, `${LONG}${i}`]));
  const places = objectPlaces(streams).filter(({ name }) => !content.some((c) => c.test(name)));
  let read = 0;
  const beyond = places.flatMap((place) => {
    const whole = new Set<string>();
    for (const event of eventsOf(create(carry), runWith(place, more))) for (const { text } of textsOf(event, event.type)) if (text.length > SIZE) whole.add(text.slice(-8));
    if (whole.size > 0) read++;
    return whole.size > 3 ? [`${place.name}: ${whole.size} of ${PIECES}`] : [];
  });
  return { places: places.length, read, beyond };
}

/** Members whose value a provider sealed and reads again: a changed character makes the next request fail. */
const SEALED = /(?:signature|encrypted_?content|encrypted_?stdout|redacted_?data|^data$|opaque)$/i;
/** As long as a real one, with a run of letters in it that has the form of a key. */
const sealedLike = (n: number): string => `Ep8Q${"aB3dEf6hIj9kLmN0".repeat(12)}+sk-proj-${"aB3dEf6hIj9kLmN0".repeat(3)}/${"pQ7rSt4uVw1xYz5A".repeat(12)}${String(n).padStart(4, "0")}==`;

/** Such a value can also be a whole record of its own, with spaces, a link and a name with a value in it. */
const sealedRecord = (n: number): string => JSON.stringify({ id: `rs_${n}`, note: "keep this as it is", next: `https://h.test/?token=${"aB3d".repeat(8)}`, password: "hunter2hunter2", v: sealedLike(n) }, null, 1);

/** Members that hold an id: a call and its result find each other by it, and a resume the call. */
const IDS = /^(?:id|.*(?:_id|Id|ID)|uuid)$/;

/** One line for each place of a value that went out in the recording and that does not come out byte for byte once `made` stands there. */
function changedValues({ create, streams, carry }: Omit<PlantOptions, "content">, isOne: (member: string, value: string, place: string) => boolean, made: (n: number, value: string) => string): { places: string[]; changed: string[]; masked: string[] } {
  const seen = new Set<string>();
  const changed: string[] = [];
  const masked: string[] = [];
  const outOf = (stream: readonly JsonValue[]): string => JSON.stringify(eventsOf(create(carry), stream));
  for (const stream of [...streams].sort((a, b) => a.length - b.length)) {
    let plain: string | undefined;
    for (const native of stream) {
      for (const { name, path } of objectsOf(native, "", [])) {
        let at: JsonValue = native;
        for (const k of path) at = (at as { [k: string | number]: JsonValue })[k]!;
        for (const [k, v] of Object.entries(at as JsonObject)) {
          const place = `${name}.${k}`;
          if (typeof v !== "string" || seen.has(place) || !isOne(k, v, name)) continue;
          // Only what goes out can be changed on the way.
          if (!(plain ??= outOf(stream)).includes(JSON.stringify(v))) continue;
          seen.add(place);
          const value = made(seen.size, v);
          // The same value can stand in several frames of a run, and the package may read any of them.
          const other = JSON.parse(JSON.stringify(stream).replaceAll(JSON.stringify(v), JSON.stringify(value).replaceAll("$", "$$$$"))) as JsonValue[];
          const out = outOf(other);
          if (out.includes(JSON.stringify(value))) continue;
          changed.push(place);
          if (out.includes("[removed") && !plain.includes("[removed")) masked.push(place);
        }
      }
    }
  }
  return { places: [...seen], changed, masked };
}

/** What a provider sealed. Only members with such a name are known, and only places that stand in a recording are seen. */
export const changedSeals = ({ form, ...options }: Omit<PlantOptions, "content"> & { form: "one run of letters" | "a record as JSON" }): { places: string[]; changed: string[]; masked: string[] } =>
  changedValues(options, (k, v, place) => v.length >= 40 && SEALED.test(k) && !/<(?:image|input_image|input_audio|audio|file)>|inlineData|source/i.test(place), form === "a record as JSON" ? sealedRecord : sealedLike);

/** A model's name, although it ends like an id: nothing is found again by it, and it goes out like the other words of a provider,
 *  without known forms of keys. */
const MODEL_NAMES = /^model_?ids?$/i;

/** An id is never masked, also when it has the form of a key. `masked`: of the changed ones, those that came out with a mark in them. */
export const changedIds = (options: Omit<PlantOptions, "content">): { places: string[]; changed: string[]; masked: string[] } => changedValues(options, (k, v) => IDS.test(k) && !MODEL_NAMES.test(k) && v.length >= 6, (n) => `sk-proj-aB3dEf6hIj9kLmN0pQ7rS${String(n).padStart(4, "0")}`);
