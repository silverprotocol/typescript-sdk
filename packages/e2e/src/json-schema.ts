/**
 * json-schema.ts: core's schema as a JSON Schema, for programs in another
 * language. It says exactly what core's own schema says, but for the one rule that its description names; json-schema.test.ts
 * compares the two with an independent validator, and writes the file with
 * REGEN=1.
 */
import * as core from "@silverprotocol/core";
import { z } from "zod";

type Json = { [k: string]: unknown };
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

const named = Object.entries(core as Record<string, unknown>).filter((e): e is [string, z.ZodType] => /^Ag[A-Z]/.test(e[0]) && e[1] instanceof z.ZodType);

const need = (...members: string[]): Json => ({ required: members });
/** The list is there and not empty. */
const entry = (list: string): Json => ({ required: [list], properties: { [list]: { minItems: 1 } } });
const when = (properties: Json, then: Json, otherwise?: Json): Json => ({ if: { properties, required: Object.keys(properties) }, then, ...(otherwise !== undefined ? { else: otherwise } : {}) });

/**
 * The rules between members, which core states in code. Each is found by the
 * members of its object, and each has to be found: a rule without a place, or a
 * new rule in core, fails the test.
 */
const RULES: { what: string; is: (p: Json, s: Json) => boolean; add: Json }[] = [
  { what: "a grant only on a yes", is: (p) => "grantModeId" in p && "requestState" in p && isObject(p["status"]), add: { if: need("grantModeId"), then: { properties: { status: { const: "resolved" } } } } },
  { what: "an A2UI action that wants a response", is: (p) => "wantResponse" in p && "sourceComponentId" in p, add: when({ wantResponse: { const: true } }, need("actionId")) },
  { what: "an A2UI error names one of two", is: (p) => "functionCallId" in p && isConst(p["a2uiMessage"], "error"), add: { oneOf: [need("surfaceId"), need("functionCallId")], ...when({ code: { const: "VALIDATION_FAILED" } }, need("path")) } },
  { what: "a send carries something, and names what it answers", is: (p) => isConst(p["kind"], "send"), add: { anyOf: ["messages", "answers", "results"].map(entry), if: { anyOf: ["answers", "results"].map(entry) }, then: need("forInputId"), else: { not: need("forInputId") } } },
  { what: "a rejected receipt says why", is: (p) => "rejection" in p && "notApplied" in p, add: when({ status: { const: "rejected" } }, need("rejection"), { not: need("rejection") }) },
  { what: "a rejection about a place in the input names it", is: (p) => "class" in p && "entries" in p && "path" in p, add: when({ class: { enum: ["malformed", "unknown-value", "major-mismatch", "not-implemented"] } }, need("path")) },
  { what: "all messages of a turn are removed by its name", is: (p) => isConst(p["type"], "message.remove"), add: when({ id: { const: "*" } }, need("turnId")) },
  { what: "a memory.write has a value or a patch", is: (p) => isConst(p["type"], "memory.write"), add: { oneOf: [need("value"), need("patch")] } },
];
const isConst = (v: unknown, value: string): boolean => isObject(v) && v["const"] === value;

/** Walks the schema and adds what core states in code. Gives the names of the rules that found a place. */
function addRules(node: unknown, found: Set<string>): void {
  if (Array.isArray(node)) return node.forEach((one) => addRules(one, found));
  if (!isObject(node)) return;
  const p = node["properties"];
  if (isObject(p)) {
    for (const rule of RULES) {
      if (!rule.is(p, node)) continue;
      found.add(rule.what);
      Object.assign(node, rule.add);
    }
    if (isObject(p["require"]) && p["require"]["type"] === "array") Object.assign(p["require"], { minItems: 1, uniqueItems: true, items: { type: "string", minLength: 1 } });
    if (isObject(p["protocol"]) && isObject(p["version"])) p["version"] = { type: "string", pattern: "^1\\." };
  }
  for (const [k, v] of Object.entries(node)) if (k !== "if" && k !== "then" && k !== "else") addRules(v, found);
}

/** The whole file. Every type stands under `$defs` by the name it has in core. */
export function buildJsonSchema(): { schema: Json; rules: { found: string[]; all: string[] } } {
  const registry = z.registry<{ id: string }>();
  const seen = new Set<z.ZodType>();
  for (const [name, type] of named) {
    if (seen.has(type)) continue; // another name for the same one
    seen.add(type);
    registry.add(type, { id: name });
  }
  const { schemas } = z.toJSONSchema(registry, { target: "draft-2020-12", io: "input", unrepresentable: "any", uri: (id) => `#/$defs/${id}` });
  const defs: Json = {};
  for (const [name, one] of Object.entries(schemas).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const { $schema: _schema, $id: _id, ...rest } = one as Json;
    defs[name] = rest;
  }
  const shared = isObject(defs["__shared"]) ? (defs["__shared"] as Json)["$defs"] : undefined;
  delete defs["__shared"];
  if (isObject(shared)) Object.assign(defs, shared);
  const text = JSON.stringify(defs).replaceAll("#/$defs/__shared#/$defs/", "#/$defs/");
  const all = JSON.parse(text) as Json;
  const found = new Set<string>();
  addRules(all, found);
  return {
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      title: `AgJSON ${core.AGJSON_VERSION}`,
      description: "The types of AgJSON by name, under $defs. It is as strict as a producer has to be. A consumer ignores an event that does not fit and keeps its place in the order; see the specification, section 0.2. One rule cannot be said in a JSON Schema: no two answers of an input have the same askId.",
      $defs: all,
    },
    rules: { found: [...found].sort(), all: RULES.map(({ what }) => what).sort() },
  };
}
