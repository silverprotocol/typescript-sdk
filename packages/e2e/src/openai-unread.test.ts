/**
 * What this package can't read, over every OpenAI recording: each native event, item and part
 * whose kind is not known leaves a notice and nothing of itself.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AgEvent, type JsonValue } from "@silverprotocol/core";
import { createOpenaiNormalizer, OPENAI_CARRIED, OPENAI_NOT_CARRIED } from "@silverprotocol/openai-agents";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (file: string): JsonValue[] => JSON.parse(readFileSync(join(ROOT, file), "utf8")) as JsonValue[];
const list = (dir: string, name: RegExp): string[] => readdirSync(join(ROOT, dir)).flatMap((f) => (name.test(f) ? [join(dir, f)] : []));
const RECORDINGS: string[] = [
  ...readdirSync(join(ROOT, "corpus")).map((s) => join("corpus", s, "openai.native.json")).filter((f) => existsSync(join(ROOT, f))),
  ...list("fixtures/openai-hosted", /native\.json$/),
];

const NAME = "zz_not_known";
const MARK = "PLANTED";
type Path = (string | number)[];
const isObject = (v: unknown): v is { [k: string]: JsonValue } => typeof v === "object" && v !== null && !Array.isArray(v);

/** Each place of a native whose `type` or `name` says what a thing is: the event, an item, a part. */
function kinds(native: JsonValue): Path[] {
  if (!isObject(native)) return [];
  const out: Path[] = [["type"]];
  if (native.type === "run_item_stream_event") {
    out.push(["name"]);
    if (isObject(native.item) && isObject(native.item.rawItem)) {
      if (typeof native.item.rawItem.type === "string") out.push(["item", "rawItem", "type"]);
      // Not the parts of a tool's result: one of a new kind goes out whole.
      const parts = native.item.rawItem.content;
      if (Array.isArray(parts)) parts.forEach((part, i) => isObject(part) && typeof part.type === "string" && out.push(["item", "rawItem", "content", i, "type"]));
    }
  }
  const event = isObject(native.data) && native.data.type === "model" && isObject(native.data.event) ? native.data.event : undefined;
  if (event !== undefined && typeof event.type === "string") {
    out.push(["data", "event", "type"]);
    if (event.type === "response.output_item.done" && isObject(event.item)) out.push(["data", "event", "item", "type"]);
  }
  return out;
}
const at = (v: JsonValue, path: Path): unknown => path.reduce<unknown>((x, k) => Reflect.get(x as object, k), v);
/** The native with another name at `path`, and a planted member beside it. */
function changed(native: JsonValue, path: Path, name: string): JsonValue {
  const copy = structuredClone(native);
  const owner = at(copy, path.slice(0, -1)) as object;
  Reflect.set(owner, path.at(-1) as string, name);
  Reflect.set(owner, "zz_member", MARK);
  return copy;
}
function run(natives: JsonValue[], carryOriginal = false): AgEvent[][] {
  const n = createOpenaiNormalizer({ invokeId: "i", carryOriginal });
  return [...natives.map((e) => n.push(e)), n.flush()];
}
type Notice = { unit?: unknown; reason?: unknown; name?: unknown; native?: unknown };
const notices = (events: AgEvent[]): Notice[] => events.filter((e) => e.type === "ext.openai.unparsed") as Notice[];
const isSign = (e: AgEvent): boolean => e.type === "ext.openai.unparsed" || e.type === "error";

/** The first of each kind in each place, over all recordings. */
const CASES: { file: string; index: number; path: Path; label: string }[] = [];
const seen = new Set<string>();
for (const file of RECORDINGS) {
  read(file).forEach((native, index) => {
    for (const path of kinds(native)) {
      const kind = [native, isObject(native) ? native.data : undefined].flatMap((v) => (isObject(v) ? [v.type, v.name, isObject(v.event) ? v.event.type : undefined] : []));
      const label = `${path.join(".")} of ${kind.filter((k) => typeof k === "string").join(" ")}${path.includes("item") ? ` ${String(at(native, path))}` : ""}`;
      if (!seen.has(label)) CASES.push({ file, index, path, label });
      seen.add(label);
    }
  });
}

describe("a native whose kind is not known", () => {
  it("the recordings hold enough kinds", () => expect(CASES.length).toBeGreaterThan(40));

  it.each(CASES)("$label", ({ file, index, path }) => {
    const natives = read(file);
    const plain = run(natives).flat();
    const long = `${MARK}${"x".repeat(60)}`;
    for (const name of [NAME, long]) {
      const events = run(natives.map((n, i) => (i === index ? changed(n, path, name) : n))).flat();
      for (const e of events) expect(AgEvent.safeParse(e).success).toBe(true);
      expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i));
      expect(events.filter(isSign).length).toBeGreaterThan(plain.filter(isSign).length);
      expect(JSON.stringify(events)).not.toContain(MARK);
      expect(notices(events).some((e) => e.name === NAME)).toBe(name === NAME);
      for (const e of notices(events)) expect(Object.keys(e).sort().filter((k) => k !== "name")).toEqual(["reason", "seq", "type", "unit"]);
    }
    // With the request, the original is there.
    expect(JSON.stringify(notices(run(natives.map((n, i) => (i === index ? changed(n, path, NAME) : n)), true).flat()))).toContain(MARK);
  });

  it("no event at all, but another value: a notice or an error, each time", () => {
    const natives = read("corpus/echo-gpt62sol/openai.native.json");
    natives.forEach((_, index) => {
      for (const value of [null, true, 0, "", "x", [], {}]) {
        const [...pushes] = run(natives.map((n, i) => (i === index ? value : n)));
        expect(pushes[index]?.some(isSign), JSON.stringify(value)).toBe(true);
      }
    });
  });
});

describe("what is left out on purpose", () => {
  const created: JsonValue = { type: "raw_model_stream_event", data: { type: "model", event: { type: "response.created", response: { id: "r1" } } } };
  it.each(OPENAI_NOT_CARRIED)("%s: no notice, and nothing of it", (type) => {
    const event: JsonValue = { type: "raw_model_stream_event", data: { type: "model", event: { type, item_id: "x", delta: MARK } } };
    expect(run([created, event])[1]).toEqual([]);
    // The control: a kind that is not on the list leaves one.
    const other: JsonValue = { type: "raw_model_stream_event", data: { type: "model", event: { type: `${type}.zz`, item_id: "x", delta: MARK } } };
    expect(run([created, other])[1]).toMatchObject([{ type: "ext.openai.unparsed", unit: "event", reason: "unknown", name: `${type}.zz` }]);
  });
});

describe("what is sent as it came", () => {
  const PACKAGE = join(ROOT, "..", "openai-agents");
  const carriers = OPENAI_CARRIED.map(({ carrier }) => carrier).sort();

  it("the list has each event of its own that the package can send, and the README names them all", () => {
    const source = readFileSync(join(PACKAGE, "src", "index.ts"), "utf8");
    const sent = new Set([...source.matchAll(/emitExt\(\s*"openai",\s*"([a-z-]+)"/g)].map(([, name]) => `ext.openai.${name ?? ""}`));
    sent.delete("ext.openai.unparsed"); // the notice: it says that something was not sent
    expect([...sent].sort()).toEqual(carriers);
    expect([...source.matchAll(/emitExt\((?!\s*"openai",\s*")/g)]).toEqual([]);
    const readme = readFileSync(join(PACKAGE, "README.md"), "utf8");
    for (const carrier of carriers) expect(readme).toMatch(new RegExp(`\`(ext\\.openai\\.)?${carrier.slice("ext.openai.".length)}\``));
  });

  it("a text's token probabilities are left out, and no notice says so: the README does", () => {
    const text: JsonValue = { type: "raw_model_stream_event", data: { type: "model", event: { type: "response.output_text.delta", item_id: "m", delta: "Hi", logprobs: [{ token: MARK, logprob: -1 }] } } };
    const events = run([{ type: "raw_model_stream_event", data: { type: "model", event: { type: "response.created", response: { id: "r1" } } } }, text]).flat();
    expect(events.map((e) => e.type)).toContain("text.delta");
    expect(JSON.stringify(events)).not.toContain(MARK);
    expect(events.filter(isSign)).toEqual([]);
  });
});
