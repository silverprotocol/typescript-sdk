#!/usr/bin/env node
/**
 * check-api-surface.mjs — the public-API snapshot gate.
 *
 *   node scripts/check-api-surface.mjs            # check every package against its snapshot
 *   node scripts/check-api-surface.mjs --write    # rewrite the snapshots (a reviewed act)
 *
 * For each published package, the entry's exports are listed with the TypeScript
 * compiler API, and each is recorded with its release tag (`@beta`, `@internal`,
 * else public) and its declaration text AS EMITTED to .d.ts (declaration emit runs
 * in memory; nothing is written). The declaration text carries a zod schema's
 * shape and a function's signature, so a renamed field or parameter is a change,
 * not only a renamed symbol. Snapshots live in api-surface/<package>.api.json,
 * and in <package>.<entry>.api.json for a further entry of a package.
 *
 * A public declaration can take members from one that is not public: it extends a
 * `@beta` interface, or intersects a type the package does not export. Those
 * members are part of the public shape, so the entry also records each such
 * declaration's text (`uses`), found through further ones too. A type the
 * package does not export has no entry of its own, so it is recorded wherever a
 * public declaration names it, in a member, a parameter or a return type as well.
 * A `@beta` type named only there is governed by its own entry.
 *
 * What fails (exit 1) as a public-API change, per the 1.x policy's promise over
 * PUBLIC symbols (marked ✗):
 *   - a public symbol ADDED (the snapshot must be updated deliberately with --write);
 *   - a public symbol REMOVED, or its declaration text CHANGED, or the text of a
 *     declaration it uses;
 *   - a symbol whose tag changed (a `@beta` symbol losing its tag is a public
 *     addition; a public symbol gaining `@beta` withdraws a promise).
 * An added, removed or changed `@beta` symbol is outside the promise (marked •). It
 * fails too, as a stale snapshot, so the committed snapshots always say what the
 * packages export and --write changes nothing when the gate is green. `@internal`
 * symbols are listed so an accidental export shows, and treated like `@beta`.
 *
 * Every run first checks the rules themselves against small examples (selfTest).
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// The gate drives the TypeScript compiler API (parsed config, program, declaration
// emit). TypeScript 7's native package ships no stable JS API yet, so the gate loads
// TypeScript 6 through the `typescript-api` alias while the build and the published
// .d.ts come from TypeScript 7. The snapshot therefore records declarations as 6's
// emitter writes them: a change TypeScript 7 alone makes to emitted declaration
// text (member order, for one) is invisible here. Drop the alias for `typescript`
// once TypeScript 7 ships a stable JS API.
const ts = createRequire(join(root, "package.json"))("typescript-api");
const PACKAGES = ["core", "richtext", "claude-agent-sdk", "openai-agents", "google-adk", "vercel-ai", "pi"];
const SNAP_DIR = join(root, "api-surface");
// Cross-package imports resolve to each package's src through the root typecheck
// config's `paths`, never through a built dist/: the snapshot must not depend on
// whether a build ran first (CI runs this gate before any build).
const rootConfig = ts.getParsedCommandLineOfConfigFile(join(root, "tsconfig.json"), {}, {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic: (d) => {
    throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
  },
});
const SRC_PATHS = rootConfig.options.paths ?? {};
if (Object.keys(SRC_PATHS).length === 0) throw new Error("tsconfig.json declares no `paths` for the @silverprotocol packages");
// A package missing from either list would resolve through node_modules to a
// possibly stale dist/ (or not be checked at all), so both must name every one.
for (const dir of readdirSync(join(root, "packages")).filter((d) => d !== "e2e" && existsSync(join(root, "packages", d, "package.json")))) {
  if (!PACKAGES.includes(dir)) throw new Error(`packages/${dir} is not in check-api-surface's PACKAGES list`);
  if (SRC_PATHS[`@silverprotocol/${dir}`] === undefined) throw new Error(`tsconfig.json has no \`paths\` entry for @silverprotocol/${dir}`);
}
const write = process.argv.includes("--write");

/** The names in a declaration, by name: true for one it takes its shape from (what an interface or class extends, and
 *  what a type alias is made of at its top level: an intersection, a union, a utility type's arguments), false for one
 *  named only inside a member, a parameter or a return type. */
function namesIn(declText) {
  const sf = ts.createSourceFile("decl.d.ts", declText, ts.ScriptTarget.Latest, true);
  const names = new Map();
  const visit = (node, shape) => {
    const add = (name) => names.set(name.getText(sf), shape || names.get(name.getText(sf)) === true);
    if (ts.isTypeReferenceNode(node)) add(node.typeName);
    if (ts.isImportTypeNode(node) && node.qualifier !== undefined) add(node.qualifier);
    if (ts.isExpressionWithTypeArguments(node)) add(node.expression);
    if (ts.isTypeQueryNode(node)) add(node.exprName);
    const inside = shape && !ts.isTypeLiteralNode(node) && !ts.isFunctionTypeNode(node) && !ts.isConstructorTypeNode(node);
    ts.forEachChild(node, (child) => visit(child, inside));
  };
  for (const st of sf.statements) {
    ts.forEachChild(st, (child) => visit(child, ts.isHeritageClause(child) || (ts.isTypeAliasDeclaration(st) && child === st.type)));
  }
  return names;
}

/** The declarations that are not public and that `decl` depends on, by name: each it takes its shape from, and each
 *  unexported one it names at all. `lookup(name)` gives a name's `{ tag, decl }`, or undefined for one this repository
 *  does not declare. A public one is governed by its own entry. */
function usedBy(decl, lookup) {
  const out = {};
  const walk = (texts) => {
    for (const [name, shape] of texts.flatMap((t) => [...namesIn(t)])) {
      const found = lookup(name);
      if (found === undefined || found.tag === "public" || Object.hasOwn(out, name)) continue;
      if (!shape && found.tag !== "unexported") continue;
      out[name] = found.decl;
      walk(found.decl);
    }
  };
  walk(decl);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** What changed between two surfaces: one `{ name, what, promised }` per symbol; `promised` is a public-API change. */
function changes(then, now) {
  const out = [];
  for (const name of new Set([...Object.keys(then), ...Object.keys(now)])) {
    const a = then[name];
    const b = now[name];
    const same = (key) => JSON.stringify(a[key]) === JSON.stringify(b[key]);
    let what;
    if (a === undefined) what = `added (${b.tag})`;
    else if (b === undefined) what = `removed (${a.tag})`;
    else if (a.tag !== b.tag) what = `tag ${a.tag} → ${b.tag}`;
    else if (!same("decl") || !same("module")) what = `declaration changed (${b.tag})`;
    else if (!same("uses")) {
      const names = new Set([...Object.keys(a.uses ?? {}), ...Object.keys(b.uses ?? {})]);
      const moved = [...names].filter((n) => JSON.stringify(a.uses?.[n]) !== JSON.stringify(b.uses?.[n]));
      what = `a declaration it uses changed (${b.tag}): ${moved.join(", ")}`;
    }
    if (what === undefined) continue;
    const retagged = a !== undefined && b !== undefined && a.tag !== b.tag;
    out.push({ name, what, promised: retagged || a?.tag === "public" || b?.tag === "public" });
  }
  return out;
}

/** The rules above, on small examples: a gate that stops telling a change must not stay green. */
function selfTest() {
  const surface = (types) =>
    Object.fromEntries(
      Object.entries(types)
        .filter(([, t]) => t.tag !== "unexported")
        .map(([name, { tag, decl }]) => {
          const uses = tag === "public" ? usedBy([decl], (n) => (types[n] === undefined ? undefined : { tag: types[n].tag, decl: [types[n].decl] })) : {};
          return [name, { module: "index", tag, decl: [decl], ...(Object.keys(uses).length > 0 ? { uses } : {}) }];
        }),
    );
  const base = (tag, member) => ({ tag, decl: `interface Base { ${member} }` });
  const verdict = (user, tag) => {
    const at = (member) => surface({ Base: base(tag, member), User: { tag: "public", decl: user } });
    return changes(at("a: string;"), at("a: number;")).find((c) => c.name === "User")?.promised === true;
  };
  const inheriting = ["interface User extends Base { b: string }", "declare class User extends Base { }", "type User = Base & { b: string }", "type User = { b: string } | (Base & { c: string })", "type User = Omit<Base, 'x'>", "type User = Base[]", 'type User = import("x").Base & { b: string }'];
  const mentioning = ["interface User { b: Base }", "declare function User(x: Base): Base", "type User = { b: Base }", "type User = (x: Base) => void", "declare const User: Map<string, Base>"];
  const cases = [
    ...inheriting.flatMap((d) => ["beta", "internal", "unexported"].map((tag) => [verdict(d, tag), true, `${d}, Base ${tag}`])),
    ...mentioning.flatMap((d) => ["beta", "internal", "unexported"].map((tag) => [verdict(d, tag), tag === "unexported", `${d}, Base ${tag}`])),
  ];
  const chain = (member) => surface({ Root: { tag: "unexported", decl: `interface Root { ${member} }` }, Base: { tag: "beta", decl: "interface Base extends Root { }" }, User: { tag: "public", decl: "interface User extends Base { }" } });
  cases.push([changes(chain("a: string;"), chain("a: number;")).some((c) => c.name === "User" && c.promised), true, "a chain of two"]);
  const beta = (member) => surface({ Base: base("beta", member) });
  cases.push([changes(beta("a: string;"), beta("a: number;")).some((c) => !c.promised), true, "a lone beta change is outside the promise"]);
  cases.push([changes(beta("a: string;"), beta("a: string;")).length, 0, "no change"]);
  const lone = (tag) => surface({ Base: base(tag, "a: string;") });
  for (const tag of ["beta", "public"])
    for (const [a, b, name] of [[{}, lone(tag), "added"], [lone(tag), {}, "removed"]]) cases.push([changes(a, b)[0].promised, tag === "public", `a ${tag} symbol ${name}`]);
  const wrong = cases.filter(([got, want]) => got !== want).map(([got, , name]) => `${name}: got ${got}`);
  if (wrong.length > 0) throw new Error(`check-api-surface's own rules are broken:\n  ${wrong.join("\n  ")}`);
}
selfTest();

/** { name: { module, tag, decl: [text], uses?: { name: [text] } } } for one package's entry exports. `siblings`
 *  holds the surfaces of the packages before it, for a declaration that inherits from another package's. */
function surfaceOf(pkg, siblings, file) {
  const pkgDir = join(root, "packages", pkg);
  const parsed = ts.getParsedCommandLineOfConfigFile(join(pkgDir, "tsconfig.json"), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => {
      throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    },
  });
  const files = parsed.fileNames.filter((f) => !f.endsWith(".test.ts") && f.startsWith(join(pkgDir, "src")));
  const options = {
    ...parsed.options,
    noEmit: false,
    declaration: true,
    emitDeclarationOnly: true,
    declarationMap: false,
    sourceMap: false,
    composite: false,
    incremental: false,
    tsBuildInfoFile: undefined,
    skipLibCheck: true,
    outDir: join(pkgDir, "dist"),
    rootDir: join(root, "packages"),
    baseUrl: root,
    paths: SRC_PATHS,
  };
  const program = ts.createProgram(files, options);
  const checker = program.getTypeChecker();
  const dts = new Map(); // module basename → emitted d.ts text
  const emitted = program.emit(
    undefined,
    (fileName, text, _bom, _onError, sources) => {
      const own = (sources ?? []).some((s) => s.fileName.startsWith(join(pkgDir, "src")));
      if (fileName.endsWith(".d.ts") && own) dts.set(basename(fileName, ".d.ts"), text);
    },
    undefined,
    true,
  );
  if (emitted.emitSkipped) throw new Error(`${pkg}: declaration emit was skipped`);

  // Declaration statements per module, by exported name.
  const printer = ts.createPrinter({ removeComments: true });
  const byModule = new Map();
  for (const [mod, text] of dts) {
    const sf = ts.createSourceFile(`${mod}.d.ts`, text, ts.ScriptTarget.Latest, true);
    const names = new Map();
    // Every top-level declaration by name, exported inline or through an
    // `export { … }` list: the checker, not the modifier, decides what's public.
    for (const st of sf.statements) {
      if (ts.isExportDeclaration(st) || ts.isImportDeclaration(st) || ts.isExportAssignment(st)) continue;
      const declared = ts.isVariableStatement(st)
        ? st.declarationList.declarations.map((d) => d.name.getText(sf))
        : st.name !== undefined
          ? [st.name.getText(sf)]
          : [];
      const code = printer.printNode(ts.EmitHint.Unspecified, st, sf).trim();
      for (const n of declared) names.set(n, [...(names.get(n) ?? []), code]);
    }
    byModule.set(mod, names);
  }

  const entry = program.getSourceFile(join(pkgDir, "src", `${file}.ts`));
  const moduleSymbol = checker.getSymbolAtLocation(entry);
  const surface = {};
  const tagOf = (decls) => {
    const tags = new Set(decls.flatMap((d) => ts.getJSDocTags(d).map((t) => t.tagName.text)));
    return tags.has("internal") ? "internal" : tags.has("beta") ? "beta" : "public";
  };
  for (const exported of checker.getExportsOfModule(moduleSymbol)) {
    const name = exported.getName();
    const target = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
    const decls = target.declarations ?? [];
    if (decls.length === 0) throw new Error(`${pkg}: export ${name} resolves to no declaration (an unresolved import?)`);
    const tag = tagOf(decls);
    const sourceFile = decls[0].getSourceFile().fileName;
    if (!sourceFile.startsWith(join(pkgDir, "src"))) {
      // A re-export from another package (e.g. a facet re-exporting a core type):
      // its shape is governed by that package's own snapshot; record the edge.
      const sibling = /\/packages\/([^/]+)\/src\//.exec(sourceFile)?.[1];
      const from = sibling !== undefined ? `@silverprotocol/${sibling}` : /.*node_modules\/(@[^/]+\/[^/]+|[^/]+)\//.exec(sourceFile)?.[1];
      if (from === undefined) throw new Error(`${pkg}: cannot name the package that declares ${name} (${sourceFile})`);
      surface[name] = { module: from, tag, decl: [`export { ${target.getName()} } from "${from}"`] };
      continue;
    }
    const mod = basename(sourceFile, ".ts");
    const decl = byModule.get(mod)?.get(target.getName()) ?? [];
    if (decl.length === 0) throw new Error(`${pkg}: no emitted declaration for ${name} (module ${mod})`);
    surface[name] = { module: mod, tag, decl };
  }
  // A name resolves to this package's own declaration first (exported or not), then to a sibling's export. A name two
  // modules declare is looked up in the module that uses it.
  for (const entry of Object.values(surface)) {
    if (entry.tag !== "public" || !byModule.has(entry.module)) continue;
    const lookup = (name) => {
      const exported = Object.hasOwn(surface, name) ? surface[name] : undefined;
      if (exported !== undefined && byModule.has(exported.module)) return exported;
      const own = byModule.get(entry.module).get(name) ?? [...byModule.values()].find((m) => m.has(name))?.get(name);
      if (own !== undefined) return { tag: "unexported", decl: own };
      return Object.values(siblings).find((s) => Object.hasOwn(s, name))?.[name];
    };
    const uses = usedBy(entry.decl, lookup);
    if (Object.keys(uses).length > 0) entry.uses = uses;
  }
  return Object.fromEntries(Object.entries(surface).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

let promised = 0;
let stale = 0;
const lines = [];
const surfaces = {};
/** A package can have further entries: "./plugin" is built from src/plugin.ts. */
const entriesOf = (pkg) => {
  const { exports = {} } = JSON.parse(readFileSync(join(root, "packages", pkg, "package.json"), "utf8"));
  return ["index", ...Object.keys(exports).map((e) => e.slice(2)).filter((e) => existsSync(join(root, "packages", pkg, "src", `${e}.ts`)))];
};
for (const [dir, file] of PACKAGES.flatMap((p) => entriesOf(p).map((e) => [p, e]))) {
  const pkg = file === "index" ? dir : `${dir}.${file}`;
  const now = surfaceOf(dir, surfaces, file);
  if (file === "index") surfaces[pkg] = now;
  const snapPath = join(SNAP_DIR, `${pkg}.api.json`);
  if (write) {
    mkdirSync(SNAP_DIR, { recursive: true });
    writeFileSync(snapPath, JSON.stringify(now, null, 2) + "\n");
    lines.push(`✎ ${pkg}: ${Object.keys(now).length} exports written to api-surface/${pkg}.api.json`);
    continue;
  }
  if (!existsSync(snapPath)) {
    promised++;
    lines.push(`✗ ${pkg}: no snapshot (api-surface/${pkg}.api.json); run with --write and review it`);
    continue;
  }
  const found = changes(JSON.parse(readFileSync(snapPath, "utf8")), now);
  promised += found.filter((c) => c.promised).length;
  stale += found.filter((c) => !c.promised).length;
  lines.push(`${found.length > 0 ? "✗" : "✓"} ${pkg}: ${Object.keys(now).length} exports`, ...found.map((c) => `  ${c.promised ? "✗" : "•"} ${c.name}: ${c.what}`));
}
console.log(lines.join("\n"));
if (promised > 0) {
  console.error(`\n${promised} public-API change(s). A deliberate change updates the snapshot with --write and is reviewed like any public-API change.`);
}
if (stale > 0) {
  console.error(`\n${stale} beta or internal change(s), outside the public promise: the snapshot is out of date. Update it with --write.`);
}
if (promised + stale > 0) process.exit(1);
