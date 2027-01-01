/**
 * OpenAI and the SDK send one failure in several events: when its item begins, when it is done, with the whole reply, and as the
 * SDK's own item. Its text is cleaned once for a run, as a long one can take a while.
 */

/** A shorter text is cleaned as fast as it is looked up. */
const LONG = 1_000;
/** So many characters are kept in all, the cleaned ones too: the oldest goes first. A longer text is cleaned each time. */
const MOST = 4_000_000;

/** `clean`, which has to depend on the text alone, once for each long text. One for each normalizer: it keeps what it has read. */
export function cleanOnce(clean: (text: string) => string): (text: string) => string {
  const known = new Map<string, string>();
  let size = 0;
  return (text) => {
    if (text.length < LONG) return clean(text);
    const before = known.get(text);
    if (before !== undefined) return before;
    const now = clean(text);
    const more = text.length + now.length;
    if (more > MOST) return now;
    for (const [oldest, its] of known) {
      if (size + more <= MOST) break;
      known.delete(oldest);
      size -= oldest.length + its.length;
    }
    known.set(text, now);
    size += more;
    return now;
  };
}
