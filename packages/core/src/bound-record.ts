import type { z } from "zod";

// Internal to core: not re-exported from index.ts, so not part of the public API.

/** zod's isPlainObject: what z.record accepts as a record. */
export function isZodPlainObject(o: object): boolean {
  if (Array.isArray(o)) return false;
  const ctor: unknown = (o as { constructor?: unknown }).constructor;
  if (ctor === undefined || typeof ctor !== "function") return true;
  const prot: unknown = (ctor as { prototype?: unknown }).prototype;
  if (typeof prot !== "object" || prot === null || Array.isArray(prot)) return false;
  return Object.prototype.hasOwnProperty.call(prot, "isPrototypeOf");
}

/** The run hook zod calls on every schema: a payload in, the same payload out with any issues pushed. */
type ZodIssueLike = { path?: PropertyKey[]; continue?: boolean };
type ZodPayload = { value: unknown; issues: ZodIssueLike[] };
type ZodRun = (payload: ZodPayload, ctx: { abortEarly?: boolean } | undefined) => unknown;

/** The record definition this guard was written against (zod 4.6.x): exactly these keys. */
const RECORD_DEF_KEYS = ["keyType", "type", "valueType"];

/** The records `boundRecord` bound. */
const BOUND = new WeakSet<object>();

/** True when `boundRecord` bound this record instance. For core's own tests; a host never sees it. */
export function isBoundRecord(rec: unknown): boolean {
  return typeof rec === "object" && rec !== null && BOUND.has(rec);
}

/**
 * Why `boundRecord` leaves a record to zod's own loop, or `undefined` when it
 * binds it: the record's internals are not the shape the guard was written
 * against (a later zod), or its key schema is anything but a bare `z.string()`
 * (the guard does not run key schemas). For core's own tests; a host never
 * sees it.
 */
export function boundRecordSkipReason(rec: unknown): string | undefined {
  const zod = (rec as { _zod?: { def?: unknown; run?: unknown } } | null)?._zod;
  if (zod === undefined || typeof zod.run !== "function") return "no _zod.run";
  const def = zod.def as { type?: unknown; keyType?: unknown; valueType?: unknown } | undefined;
  if (def === undefined || def === null || typeof def !== "object") return "no _zod.def";
  const keys = Object.keys(def).sort();
  if (keys.length !== RECORD_DEF_KEYS.length || keys.some((k, i) => k !== RECORD_DEF_KEYS[i])) return `record def keys ${keys.join(",")}`;
  if (def.type !== "record") return `def.type ${String(def.type)}`;
  const keyDef = (def.keyType as { _zod?: { def?: unknown } } | undefined)?._zod?.def as
    | { type?: unknown; checks?: unknown; coerce?: unknown; format?: unknown }
    | undefined;
  if (keyDef === undefined || keyDef === null || typeof keyDef !== "object") return "no key def";
  if (typeof (def.valueType as { _zod?: { run?: unknown } } | undefined)?._zod?.run !== "function") return "no value run";
  if (keyDef.type !== "string") return `key type ${String(keyDef.type)}`;
  if (Array.isArray(keyDef.checks) && keyDef.checks.length > 0) return "key checks";
  if (keyDef.checks !== undefined && !Array.isArray(keyDef.checks)) return "key checks not an array";
  if (keyDef.coerce === true) return "key coerce";
  if (keyDef.format !== undefined) return `key format ${String(keyDef.format)}`;
  return undefined;
}

/**
 * A `z.record(z.string(), value)` (applied with `.apply(boundRecord)`), with
 * one addition: under `validate` (zod's abortEarly), the record stops at the
 * first value whose failure aborts and keeps only that value's issues, as
 * zod's array loop stops at the first aborting element. zod's record loop has
 * no such stop, so without this a record of N failing values builds N issue
 * sets before `validate` returns false. Under `validate` a bound record checks
 * each value once, and a record whose values all pass gets the output zod's
 * parse builds; a symbol key, an async value schema or a non-aborting issue
 * hands the record to zod's own parse, which checks the values again. Without
 * abortEarly (`parse`, `safeParse`) the record is zod's own, issue for issue.
 *
 * When it does not bind (the record is left to zod's own loop, unbounded; a
 * failure while binding is caught, so binding never fails the import):
 * - a key schema other than a bare `z.string()` (checks, a string format such
 *   as `z.email()`, coerce, or any non-string key type): the guard does not
 *   run key schemas;
 * - zod record internals that are not the shape this guard was written
 *   against (a later zod), or a run slot that cannot be written or ignores
 *   the write.
 * Core's suite asserts that core's own records are bound at the locked zod
 * (bounded-parse.test.ts), so either case goes red there. A later zod that
 * keeps these internals but stops calling `_zod.run` from `validate` is not
 * detected here: the records stay "bound" and the guard never runs. Only the
 * suite's counted legs, at the locked zod, see that.
 *
 * The guard lives on this schema instance. A schema derived from it
 * (`.describe`, `.meta`, `.refine`, `.clone`, …) is a new instance with zod's
 * own loop; `.optional()` and `.nullable()` wrap the bound instance and keep it.
 */
export function boundRecord<R extends z.ZodRecord<z.ZodString, z.ZodType>>(rec: R): R {
  try {
    bind(rec);
  } catch {
    // A zod whose run slot cannot be written: the record stays on zod's own loop.
  }
  return rec;
}

function bind(rec: z.ZodRecord<z.ZodString, z.ZodType>): void {
  if (boundRecordSkipReason(rec) !== undefined) return;
  const value = (rec._zod.def as unknown as { valueType: { _zod: { run: ZodRun } } }).valueType;
  const own = rec as unknown as { _zod: { run: ZodRun } };
  const run = own._zod.run;
  const guarded: ZodRun = (payload, ctx) => {
    const input = payload.value;
    if (ctx?.abortEarly === true && input !== null && typeof input === "object" && !Array.isArray(input) && isZodPlainObject(input)) {
      // zod's record reads own enumerable keys in Reflect.ownKeys order (the
      // string keys, then the symbols) and skips `__proto__`. Each value is
      // checked once; the first aborting failure ends the record.
      const out: Record<string, unknown> = {};
      let settled = true; // false: leave the record to zod's own parse
      for (const key of Reflect.ownKeys(input)) {
        if (!Object.prototype.propertyIsEnumerable.call(input, key) || key === "__proto__") continue;
        if (typeof key !== "string") {
          settled = false; // a symbol key: zod's parse reports it (every value has passed)
          break;
        }
        const r = value._zod.run({ value: (input as Record<string, unknown>)[key], issues: [] }, ctx) as ZodPayload | Promise<unknown>;
        if (r instanceof Promise) {
          settled = false; // an async value schema: zod's own parse decides
          break;
        }
        if (r.issues.length > 0) {
          if (r.issues.some((i) => i.continue !== true)) {
            for (const i of r.issues) {
              i.path = [key, ...(i.path ?? [])];
              payload.issues.push(i);
            }
            return payload;
          }
          settled = false; // only non-aborting issues: zod's parse collects them
          break;
        }
        out[key] = r.value;
      }
      if (settled) {
        // Every value passed: the record's output is the one zod's parse builds.
        payload.value = out;
        return payload;
      }
    }
    return run(payload, ctx);
  };
  own._zod.run = guarded;
  // Marked only if the write took: a zod whose run slot ignores writes leaves the record unbound.
  if (own._zod.run === guarded) BOUND.add(rec);
}
