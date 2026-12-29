/**
 * The text of a failure goes out without known forms of keys. A text that is equal to it can stand a second time in what this
 * package only passes on, in the same event or in a later one of the run: there it loses them, too. Nothing else changes.
 */
import { type AgEvent, type JsonValue, publicErrorText } from "@silverprotocol/core";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** How many texts are kept, and how much of them in all: the oldest goes first. */
const TEXTS = 1000;
const CHARACTERS = 4_000_000;

/** Failures whose text has lost something, each with what is left of it. */
export class CleanedTexts {
  readonly #texts = new Map<string, string>();
  #size = 0;
  get size(): number {
    return this.#texts.size;
  }
  of(text: string): string | undefined {
    return this.#texts.get(text);
  }
  note(text: string, left: string): void {
    if (text.length > CHARACTERS || this.#texts.has(text)) return;
    this.#texts.set(text, left);
    this.#size += text.length;
    for (const oldest of this.#texts.keys()) {
      if (this.#texts.size <= TEXTS && this.#size <= CHARACTERS) break;
      this.#texts.delete(oldest);
      this.#size -= oldest.length;
    }
  }
  /** Runs `make`, and keeps what {@link failureText} cleans in it. */
  during<T>(make: () => T): T {
    const before = noted;
    noted = this;
    try {
      return make();
    } finally {
      noted = before;
    }
  }
}
/** Of the run that is being read. A push ends before the next one begins. */
let noted: CleanedTexts | undefined;

/** The text of a failure as it goes out. */
export function failureText(text: string): string {
  const left = publicErrorText(text);
  if (left !== text) noted?.note(text, left);
  return left;
}

/** What an event has beside what is read of it. */
const BAGS: ReadonlySet<string> = new Set(["providerMetadata", "_meta", "metadata", "messageMetadata"]);

/** The event, with each copy as the failure itself went out; the same object where there is none. */
export function withoutCopies(event: AgEvent, cleaned: CleanedTexts): AgEvent {
  const clean = (v: JsonValue): JsonValue => {
    if (typeof v === "string") return cleaned.of(v) ?? v;
    if (Array.isArray(v)) {
      const now = v.map(clean);
      return now.some((x, i) => x !== v[i]) ? now : v;
    }
    return isObject(v) ? members(v, () => true) : v;
  };
  const members = (v: Json, isRead: (name: string) => boolean): Json => {
    let out: { [k: string]: JsonValue } | undefined;
    for (const [name, was] of Object.entries(v)) {
      const now = isRead(name) ? clean(was) : was;
      if (now !== was) (out ??= { ...v })[name] = now;
    }
    return out ?? v;
  };
  const isExt = event.type.startsWith("ext.");
  return members(event as unknown as Json, (name) => (isExt ? name !== "type" : BAGS.has(name))) as unknown as AgEvent;
}
