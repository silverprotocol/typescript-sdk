/**
 * newest.ts: a run has no natural end, so what the package remembers of it has
 * a limit: the newest entries. Only the ids of tool calls stay for the whole
 * run, and what is still open.
 */

/** As many as core's assembler keeps of what is closed. */
export const KEPT = 5_000;

/** Takes the oldest entries out until `limit` are left, except those that are `open`. */
export function forgetOldest<K>(kept: Set<K> | Map<K, unknown>, limit: number = KEPT, open: (key: K) => boolean = () => false): void {
  let over = kept.size - limit;
  if (over <= 0) return;
  for (const key of kept.keys()) {
    if (open(key)) continue;
    kept.delete(key);
    if (--over === 0) return;
  }
}
