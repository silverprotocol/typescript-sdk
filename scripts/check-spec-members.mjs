#!/usr/bin/env node
/**
 * Every member that the specification's type blocks name, against the schema that core ships, both ways.
 *
 * The text writes its types in TypeScript. This reads them with the TypeScript compiler and compares each named type, each
 * kind of event, input and block with `packages/core/schema/agjson.schema.json`, which a test keeps equal to core's own
 * schema. It compares names only; `check-spec-drift.mjs` compares the values of closed sets.
 *
 *   node scripts/check-spec-members.mjs            # exit 1 on a difference that is not listed below
 *   node scripts/check-spec-members.mjs --list     # what was compared, too
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript-api";

const root = join(import.meta.dirname, "..");
const text = readFileSync(join(root, "SPEC.md"), "utf8");
const schema = JSON.parse(readFileSync(join(root, "packages/core/schema/agjson.schema.json"), "utf8"));

/** Differences that are meant, each with its reason. One that no longer occurs is an error. */
const MEANT = {};

// ── the text ────────────────────────────────────────────────────────────────
const declared = new Map(); // name -> type node
for (const [, body] of text.matchAll(/^```ts\n([\s\S]*?)^```$/gm)) {
  const file = ts.createSourceFile("block.ts", body, ts.ScriptTarget.Latest, true);
  for (const one of file.statements) {
    if ((ts.isInterfaceDeclaration(one) || ts.isTypeAliasDeclaration(one)) && !declared.has(one.name.text)) declared.set(one.name.text, one);
  }
}
const literal = (node) => (node && ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal) ? [node.literal.text] : node && ts.isUnionTypeNode(node) ? node.types.flatMap(literal) : []);
/** The objects that a type can be: each a map from member to its type node. */
function shapes(node, seen = new Set()) {
  if (node === undefined) return [];
  if (ts.isInterfaceDeclaration(node)) {
    const own = members(node.members);
    const parents = (node.heritageClauses ?? []).flatMap((h) => h.types).map((t) => shapes(declared.get(t.expression.getText()), seen));
    return parents.reduce((all, one) => all.flatMap((a) => (one.length === 0 ? [a] : one.map((b) => new Map([...b, ...a])))), [own]);
  }
  if (ts.isTypeAliasDeclaration(node)) return shapes(node.type, seen);
  if (ts.isParenthesizedTypeNode(node)) return shapes(node.type, seen);
  if (ts.isTypeLiteralNode(node)) return [members(node.members)];
  if (ts.isUnionTypeNode(node)) return node.types.flatMap((t) => shapes(t, seen));
  if (ts.isIntersectionTypeNode(node)) return node.types.map((t) => shapes(t, seen)).reduce((all, one) => all.flatMap((a) => one.map((b) => new Map([...a, ...b]))));
  if (ts.isTypeReferenceNode(node)) {
    const name = node.typeName.getText();
    if (name === "Omit") return shapes(node.typeArguments[0], seen).map((one) => new Map([...one].filter(([k]) => !literal(node.typeArguments[1]).includes(k))));
    if (seen.has(name) || !declared.has(name)) return [];
    return shapes(declared.get(name), new Set([...seen, name]));
  }
  return [];
}
const members = (list) => new Map(list.filter((m) => ts.isPropertySignature(m)).map((m) => [m.name.getText().replace(/^["']|["']$/g, ""), m.type]));

/** What every event has beside its own members: one sentence of §4. */
const base = /^Flat, typed, id-correlated\. Base on every event: `\{ ([^}]+) \}`/m.exec(text)?.[1].split(",").map((one) => one.trim().replace(/\?$/, ""));
if (base === undefined) throw new Error("SPEC.md: the sentence with the members of every event is not where it was");

// ── core ────────────────────────────────────────────────────────────────────
const defs = schema.$defs ?? schema.definitions;
function inSchema(node, seen = new Set()) {
  if (node === undefined || typeof node !== "object") return [];
  if (node.$ref !== undefined) {
    const name = node.$ref.split("/").at(-1);
    return seen.has(name) ? [] : inSchema(defs[name], new Set([...seen, name]));
  }
  const some = node.oneOf ?? node.anyOf;
  const own = node.properties === undefined ? undefined : new Map(Object.entries(node.properties));
  if (some !== undefined) {
    const arms = some.flatMap((one) => inSchema(one, seen));
    return own === undefined ? arms : arms.length === 0 ? [own] : arms.map((a) => new Map([...own, ...a]));
  }
  if (node.allOf !== undefined) return node.allOf.map((one) => inSchema(one, seen)).filter((one) => one.length > 0).reduce((all, one) => all.flatMap((a) => one.map((b) => new Map([...a, ...b]))), [own ?? new Map()]);
  return own === undefined ? [] : [own];
}
const constOf = (node) => (node?.const !== undefined ? [node.const] : (node?.enum ?? []));

// ── compare ─────────────────────────────────────────────────────────────────
const found = [];
const compared = [];
const compare = (name, inText, inCore) => {
  compared.push(name);
  for (const k of inText) if (!inCore.has(k)) found.push(`${name}.${k}: in the text, not in core`);
  for (const k of inCore) if (!inText.has(k)) found.push(`${name}.${k}: in core, not in the text`);
};
const byKind = (list, of) => {
  for (const key of ["type", "kind"]) {
    const kinds = list.map((one) => of(one.get(key)));
    // One kind may have an open name: `ext.<vendor>.<key>`.
    if (list.length > 1 && kinds.filter((k) => k.length === 0).length <= 1) {
      const out = new Map();
      list.forEach((one, i) => (kinds[i].length > 0 ? kinds[i] : ["…"]).forEach((k) => out.set(k, new Set([...(out.get(k) ?? []), ...one.keys()]))));
      return out;
    }
  }
  return undefined;
};
const all = (list) => new Set(list.flatMap((one) => [...one.keys()]));
for (const [name, node] of declared) {
  const mine = shapes(node);
  if (mine.length === 0) continue;
  if (defs[name] === undefined) {
    found.push(`${name}: a type of the text that core's schema has no name for`);
    continue;
  }
  const core = inSchema(defs[name]);
  const [a, b] = [byKind(mine, literal), byKind(core, constOf)];
  if (a === undefined || b === undefined) compare(name, all(mine), all(core));
  else {
    if (name === "AgEvent") for (const one of a.values()) for (const k of base) one.add(k);
    for (const k of a.keys()) if (b.has(k)) compare(`${name}[${k}]`, a.get(k), b.get(k));
      else found.push(`${name}[${k}]: in the text, not in core`);
    for (const k of b.keys()) if (!a.has(k)) found.push(`${name}[${k}]: in core, not in the text`);
  }
}
const news = found.filter((one) => MEANT[one] === undefined);
const stale = Object.keys(MEANT).filter((one) => !found.includes(one));
if (process.argv.includes("--list")) console.log(compared.join("\n"));
for (const one of news) console.log(`✖ ${one}`);
for (const one of stale) console.log(`✖ listed as meant, but it doesn't occur: ${one}`);
console.log(`${compared.length} types and kinds compared, ${news.length} difference(s)${Object.keys(MEANT).length > 0 ? `, ${Object.keys(MEANT).length} meant` : ""}`);
if (news.length + stale.length > 0 || compared.length < 40) process.exitCode = 1;
