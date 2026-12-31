/**
 * read-once.ts: a long text that is read again before the program goes on to something else gives the answer that it gave before. A
 * package reads the same address or the same words of a failure more than once for one event: for the question, for its details, for the
 * turn's end.
 */
/** Shorter ones are read as fast as they are looked up. */
const LONG = 1_000;
/** So many signs of them are kept, for a program that reads a whole conversation without a pause; of a longer text, that one alone. */
const MOST = 8_000_000;

/** `read`, which has to depend on the text alone, once for each long text. What is kept is gone as soon as the running code has ended.
 *  Each way to read needs a `readOnce` of its own, also the same function with another option: the memory knows a text, not how it was read. */
export function readOnce(read: (text: string) => string): (text: string) => string {
  let known: Map<string, string> | undefined;
  let size = 0;
  return (text) => {
    if (text.length < LONG || typeof queueMicrotask !== "function") return read(text);
    const before = known?.get(text);
    if (before !== undefined) return before;
    const now = read(text);
    if (known === undefined) queueMicrotask(() => (known = undefined));
    if (known === undefined || size + text.length > MOST) [known, size] = [new Map(), 0];
    known.set(text, now);
    size += text.length;
    return now;
  };
}
