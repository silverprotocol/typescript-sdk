// What survives a server process. One record for each conversation, and every step of the host is ONE conditional
// write of that record: a step has happened whole, or it has not happened. A database does the same with a version
// number on the row.

/** A server process that dies. It passes through everything, as a real crash does. */
export class Died extends Error {}

export class Store<Row> {
  readonly #rows = new Map<string, string>();
  /** Writes so far, over the life of the store. */
  writes = 0;
  /** A test sets this: the process dies just before the write with this number. */
  dieAt: number | undefined;

  get(key: string): Row | undefined {
    const text = this.#rows.get(key);
    return text === undefined ? undefined : (JSON.parse(text) as Row);
  }

  /** `step` gets a private copy and returns what to store, or undefined to leave the row as it is. */
  change(key: string, step: (row: Row | undefined) => Row | undefined): Row | undefined {
    const next = step(this.get(key));
    if (next === undefined) return undefined;
    this.writes += 1;
    if (this.writes === this.dieAt) throw new Died(`before write ${this.writes}`);
    this.#rows.set(key, JSON.stringify(next));
    return this.get(key);
  }

  delete(key: string): void {
    this.#rows.delete(key);
  }

  all(): Row[] {
    return [...this.#rows.values()].map((text) => JSON.parse(text) as Row);
  }
}
