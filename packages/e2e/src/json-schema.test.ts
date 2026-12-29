import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import * as core from "@silverprotocol/core";
import { type AgEvent, ingestAgEvents, type JsonValue, reduce } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { buildJsonSchema } from "./json-schema.js";
import { buildVectors } from "./vectors.js";

/** With REGEN=1 this test writes both files; without it, it compares. */
const DIR = join(import.meta.dirname, "..", "..", "core", "schema");
const kept = (name: string, value: unknown): void => {
  const file = join(DIR, name);
  const text = `${JSON.stringify(value, null, 1)}\n`;
  if (process.env["REGEN"] === "1") {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(file, text);
  }
  expect(existsSync(file) ? readFileSync(file, "utf8") === text : false, `${name} is not what core says now. Write it with REGEN=1 npx vitest run packages/e2e/src/json-schema.test.ts`).toBe(true);
};

// A validator that shares no code with core: the one that the MCP SDK brings along.
type Validate = (v: unknown) => boolean;
const { Ajv2020 } = createRequire(createRequire(import.meta.url).resolve("@modelcontextprotocol/sdk/client/index.js"))("ajv/dist/2020.js") as { Ajv2020: new (o: object) => { addSchema(s: object, key: string): void; compile(s: object): Validate } };
const { schema, rules } = buildJsonSchema();
const ajv = new Ajv2020({ strict: false, validateFormats: false });
ajv.addSchema(schema, "agjson");
const byName = new Map<string, Validate>();
const fits = (name: string, v: unknown): boolean => {
  const validate = byName.get(name) ?? ajv.compile({ $ref: `agjson#/$defs/${name}` });
  byName.set(name, validate);
  return validate(v);
};
const says = (name: string, v: unknown): boolean => (core as unknown as Record<string, z.ZodType>)[name]!.safeParse(v).success;

const CORPUS = join(import.meta.dirname, "..", "corpus");
const recorded: AgEvent[][] = readdirSync(CORPUS).flatMap((d) =>
  readdirSync(join(CORPUS, d)).filter((f) => f.endsWith(".agjson.json")).map((f) => {
    const golden = JSON.parse(readFileSync(join(CORPUS, d, f), "utf8")) as JsonValue[] | { events: JsonValue[] };
    return ingestAgEvents(Array.isArray(golden) ? golden : golden.events);
  }),
);

/** `v` with one change, by a fixed sequence of numbers: a member gone, or another value in its place. */
let at = 7;
const next = (n: number): number => (at = (Math.imul(at, 1664525) + 1013904223) >>> 0) % n;
const ODD: JsonValue[] = [null, 0, -1, 1.5, "", "zz", "*", [], {}, true, "resolved", "error", ["a", "a"], [""]];
function changed(v: JsonValue): JsonValue {
  const copy = structuredClone(v);
  let node: JsonValue = copy;
  for (;;) {
    if (typeof node !== "object" || node === null) return copy;
    const keys: string[] = Object.keys(node);
    if (keys.length === 0) return copy;
    const key = keys[next(keys.length)]!;
    const holder = node as { [k: string]: JsonValue };
    if (typeof holder[key] === "object" && holder[key] !== null && next(3) > 0) {
      node = holder[key];
      continue;
    }
    if (next(3) === 0 && !Array.isArray(node)) delete holder[key];
    else holder[key] = structuredClone(ODD[next(ODD.length)]!);
    return copy;
  }
}

describe("the JSON Schema of core", () => {
  it("is the file that the package ships", () => {
    kept("agjson.schema.json", schema);
  });
  it("has each rule between members that core states in code", () => {
    expect(rules.found).toEqual(rules.all);
    const source = readFileSync(join(import.meta.dirname, "..", "..", "core", "src", "agjson.ts"), "utf8");
    // A new one there needs a line in json-schema.ts, and a case below.
    expect([source.match(/\.refine\(/g)?.length, source.match(/ctx\.addIssue\(/g)?.length]).toEqual([9, 4]);
  });
  it("can't say that two answers of an input are for one question, and its description names that", () => {
    const answer = { askId: "a1", status: "resolved" };
    const twice = { protocol: "agjson", version: core.AGJSON_VERSION, threadId: "t", turnId: "t1", kind: "send", inputId: "i1", forInputId: "i0", answers: [answer, answer] };
    expect([says("AgInput", twice), fits("AgInput", twice)]).toEqual([false, true]);
    expect(schema["description"]).toContain("no two answers of an input have the same askId");
  });
  it("takes every recorded event and result, and refuses what core refuses, also after a change", () => {
    let refused = 0;
    let tried = 0;
    for (const events of recorded) {
      const { result } = reduce(events);
      expect(fits("AgReduceResult", result)).toBe(true);
      for (const [name, v] of [...events.map((e) => ["AgEvent", e] as const), ["AgReduceResult", result] as const]) {
        expect(fits(name, v)).toBe(true);
        for (let i = 0; i < 4; i++) {
          const odd = changed(v as unknown as JsonValue);
          const want = says(name, odd);
          tried++;
          if (!want) refused++;
          expect(fits(name, odd), `${name} ${JSON.stringify(odd).slice(0, 600)}`).toBe(want);
        }
      }
    }
    expect(refused).toBeGreaterThan(tried / 10);
    expect(tried).toBeGreaterThan(5_000);
  });
  it("agrees with core on each vector and on its variants", () => {
    const vectors = buildVectors();
    for (const { type, value, valid } of vectors.schema) {
      expect([says(type, value), fits(type, value)], `${type} ${JSON.stringify(value)}`).toEqual([valid, valid]);
      for (let i = 0; i < 60; i++) {
        const odd = changed(value);
        expect(fits(type, odd), `${type} ${JSON.stringify(odd)}`).toBe(says(type, odd));
      }
    }
  });
});

describe("the test vectors of core", () => {
  it("are the file that the package ships", () => {
    kept("vectors.json", buildVectors());
  });
  it("hold what core gives", () => {
    const { fold, input, read } = buildVectors();
    for (const { name, events, result, needsResync } of fold) {
      const got = reduce(ingestAgEvents(events));
      expect([got.result, got.needsResync], name).toEqual([result, needsResync]);
    }
    for (const { value, verdict } of input) {
      const got = core.checkAgInput(value);
      expect(got.ok ? { ok: true } : got).toEqual(verdict);
    }
    for (const { records, messages, reports } of read) expect(core.readStoredAgMessages(records)).toEqual({ value: messages, reports });
  });
});
