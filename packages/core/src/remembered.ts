/**
 * remembered.ts: what the assembler keeps of a run, so that a checkpoint for each native costs next to nothing, also
 * in a very long run.
 */

/** A set or map of what is open now, so a small one. After {@link Shared.share} the next change is made to a copy. */
export class Shared<T extends Set<string> | Map<string, unknown>> {
  #value: T;
  #isShared: boolean;
  constructor(value: T, isShared = false) {
    this.#value = value;
    this.#isShared = isShared;
  }
  /** For reading only. */
  get now(): T {
    return this.#value;
  }
  /** For a change. */
  get own(): T {
    if (this.#isShared) {
      this.#value = (this.#value instanceof Map ? new Map(this.#value) : new Set(this.#value as Set<string>)) as T;
      this.#isShared = false;
    }
    return this.#value;
  }
  share(): T {
    this.#isShared = true;
    return this.#value;
  }
}

/** What {@link Remembered} was at one moment. Nothing changes it afterwards. */
export interface RememberedState<V> {
  readonly layers: readonly ReadonlyMap<string, V>[];
  readonly size: number;
  readonly forgot: boolean;
}

/** How much of what is closed the assembler remembers: at least the newest of each kind. What is open always stays, and so do the
 *  ids of tool calls. A run with no natural end, such as a voice session, would else grow by an id for each turn and each
 *  message. */
export const KEPT = 5_000;

/** The largest layer of a list with a limit: what is forgotten at once. */
const LAYER = 1_000;

/**
 * A map that is only ever written to. It stands in layers, and only the newest one changes, so a state of it can be
 * kept without a copy. Layers of like size are joined, so there are few of them.
 *
 * With `atLeast`, the newest entries stay, at least that many, and the oldest layer goes.
 */
export class Remembered<V> {
  #layers: Map<string, V>[] = [];
  #size = 0;
  #forgot = false;
  #isShared = false;
  readonly #atLeast: number;

  constructor(atLeast = Number.POSITIVE_INFINITY, state?: RememberedState<V>) {
    this.#atLeast = atLeast;
    if (state === undefined) return;
    this.#layers = state.layers as Map<string, V>[];
    this.#size = state.size;
    this.#forgot = state.forgot;
    this.#isShared = true;
  }

  /** True once something was forgotten. */
  get forgot(): boolean {
    return this.#forgot;
  }

  get(key: string): V | undefined {
    for (let i = this.#layers.length - 1; i >= 0; i--) {
      const value = this.#layers[i]!.get(key);
      if (value !== undefined) return value;
    }
    return undefined;
  }

  set(key: string, value: V): void {
    const newest = this.#layers.at(-1);
    const isLimited = this.#atLeast !== Number.POSITIVE_INFINITY;
    if (newest === undefined || this.#isShared || (isLimited && newest.size >= LAYER)) {
      const layers = [...this.#layers];
      for (let [a, b] = [layers.at(-2), layers.at(-1)]; a !== undefined && b !== undefined; [a, b] = [layers.at(-2), layers.at(-1)]) {
        if (a.size > 2 * b.size || (isLimited && a.size + b.size > LAYER)) break;
        layers.splice(-2, 2, new Map([...a, ...b]));
      }
      while (layers.length > 0 && this.#size - layers[0]!.size >= this.#atLeast) {
        this.#size -= layers.shift()!.size;
        this.#forgot = true;
      }
      layers.push(new Map());
      this.#layers = layers;
      this.#isShared = false;
    }
    const top = this.#layers.at(-1)!;
    const before = top.size;
    top.set(key, value);
    this.#size += top.size - before;
  }

  share(): RememberedState<V> {
    this.#isShared = true;
    return { layers: this.#layers, size: this.#size, forgot: this.#forgot };
  }
}
