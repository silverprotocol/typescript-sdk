#!/usr/bin/env node
/**
 * check-readme-types.mjs: type-checks the code blocks of every package README.
 *
 * Every ts block is checked in strict mode, as a module of its own, against the SDK
 * versions this workspace installs. Names that the block uses and the reader brings
 * along (their agent, their store) are declared in readme-names.json, per package. A name
 * that is neither in the block nor in that file is an error: the reader cannot know it.
 *
 * A block that is no program (the shape of an event, say) carries this mark on the line
 * before it, which no reader sees:   <!-- not a program: why -->
 *
 *   node scripts/check-readme-types.mjs               check
 *   node scripts/check-readme-types.mjs --self-test   planted faults must be found
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES = join(ROOT, "packages");
const TSC = join(ROOT, "node_modules", "typescript", "bin", "tsc");
const MARK = /^\s*<!-- not a program: .+ -->\s*$/;
const MISSING = new Set([2304, 2503, 2552, 18004]); // cannot find name; no value for a shorthand
const UNTYPED = new Set([7006, 7031, 7034, 7005]); // a js block cannot write types
const RETURN_OUTSIDE = 1108;

/** Every ts and js block of a README: where it starts, its code, whether it is marked. */
export function blocksOf(markdown) {
  const lines = markdown.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^\s*(`{3,})\s*(\w*)/.exec(lines[i]);
    if (!open) continue;
    let end = i + 1;
    while (end < lines.length && lines[end].trim() !== open[1]) end++;
    const lang = { ts: "ts", typescript: "ts", tsx: "ts", js: "js", javascript: "js" }[open[2]];
    if (lang) {
      let before = i - 1;
      while (before >= 0 && lines[before].trim() === "") before--;
      out.push({ line: i + 1, lang, code: lines.slice(i + 1, end).join("\n"), marked: before >= 0 && MARK.test(lines[before]) });
    }
    i = end;
  }
  return out;
}

const paths = Object.fromEntries(
  readdirSync(PACKAGES).filter((d) => d !== "e2e" && existsSync(join(PACKAGES, d, "src", "index.ts"))).flatMap((d) => {
    // A package can have further entries: "./plugin" is built from src/plugin.ts.
    const { exports = {} } = JSON.parse(readFileSync(join(PACKAGES, d, "package.json"), "utf8"));
    const more = Object.keys(exports).map((entry) => entry.slice(2)).filter((entry) => existsSync(join(PACKAGES, d, "src", `${entry}.ts`)));
    return [["", "index"], ...more.map((entry) => [`/${entry}`, entry])].map(([name, file]) => [`@silverprotocol/${d}${name}`, [join(PACKAGES, d, "src", `${file}.ts`)]]);
  }),
);
const tsconfig = {
  compilerOptions: {
    target: "ES2024", lib: ["ES2024"], module: "NodeNext", moduleResolution: "NodeNext",
    strict: true, noEmit: true, skipLibCheck: true, allowJs: true, checkJs: true, types: ["node"], paths,
  },
  include: ["block-*"],
};
const isSyntax = (d) => d.code < 2000;

/** What tsc says about each file of `files` (name → text). */
function diagnose(files) {
  if (files.size === 0) return new Map();
  // Inside e2e, whose node_modules has every SDK.
  const dir = mkdtempSync(join(PACKAGES, "e2e", ".readme-types-"));
  try {
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify(tsconfig));
    for (const [name, text] of files) writeFileSync(join(dir, name), text);
    const found = new Map([...files.keys()].map((name) => [name, []]));
    const run = () => {
      const { stdout, stderr, status, error } = spawnSync(process.execPath, [TSC, "-p", dir, "--pretty", "false"], { cwd: dir, encoding: "utf8", maxBuffer: 1 << 28 });
      if (error) throw error;
      const out = [];
      for (const line of stdout.split("\n")) {
        const m = /^(\S.*?)\((\d+),\d+\): error TS(\d+): (.*)$/.exec(line);
        if (m && found.has(m[1])) out.push({ name: m[1], line: Number(m[2]), code: Number(m[3]), message: m[4] });
        else if (/error TS\d+/.test(line)) throw new Error(`tsc: ${line}`); // our own source, or the settings
      }
      if (status !== 0 && out.length === 0) throw new Error(`tsc failed: ${stdout}${stderr}`);
      return out;
    };
    // tsc looks at no types while any file has broken syntax: take those files out and ask again.
    let all = run();
    const broken = new Set(all.filter(isSyntax).map((d) => d.name));
    for (const d of all) if (broken.has(d.name)) found.get(d.name).push(d);
    if (broken.size > 0) {
      for (const name of broken) rmSync(join(dir, name));
      all = broken.size < files.size ? run() : [];
    }
    for (const d of all) if (!broken.has(d.name)) found.get(d.name).push(d);
    return found;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A block with a `return` of its own is the body of the reader's function: put it into one. Lines keep their numbers. */
function asBody(code) {
  const imports = [];
  const rest = code.split("\n").map((l) => (/^import .* from .*;/.test(l) ? (imports.push(l), "") : l));
  return { head: `${imports.join(" ")} export async function reader() {`, code: `${rest.join("\n")}\n}` };
}

/** Checks READMEs given as { package, file, text, names }; returns what is wrong and how much was checked. */
export function check(readmes) {
  const items = readmes.flatMap((r) => blocksOf(r.text).map((b) => ({ ...b, readme: r, path: `block-${r.package}-${b.line}.${b.lang}` })));
  const live = items.filter((b) => !b.marked);
  const text = (b) => `${b.names ?? ""} ${b.head ?? ""}\n${b.code}\nexport {};\n`; // line 1 is ours
  const ask = () => diagnose(new Map(live.map((b) => [b.path, text(b)])));
  let found = ask();
  const bodies = live.filter((b) => found.get(b.path).some((d) => d.code === RETURN_OUTSIDE));
  for (const b of bodies) Object.assign(b, asBody(b.code));
  if (bodies.length > 0) found = ask();
  const problems = [];
  const used = new Set();
  for (const b of live) {
    const missing = new Set(found.get(b.path).filter((d) => MISSING.has(d.code)).map((d) => /'([^']+)'/.exec(d.message)?.[1]));
    const known = [...missing].filter((n) => Object.hasOwn(b.readme.names, n));
    for (const n of known) used.add(`${b.readme.package} ${n}`);
    b.names = known.map((n) => b.readme.names[n]).join(" ");
  }
  for (const [path, errors] of ask()) {
    const b = live.find((x) => x.path === path);
    for (const d of errors) {
      if (b.lang === "js" && UNTYPED.has(d.code)) continue;
      const where = d.line === 1 ? `${b.line} (its names in readme-names.json)` : b.line + d.line - 1;
      problems.push(`${b.readme.file}:${where}  TS${d.code} ${d.message.slice(0, 300)}`);
    }
  }
  for (const r of readmes) for (const n of Object.keys(r.names)) if (!used.has(`${r.package} ${n}`)) problems.push(`readme-names.json: ${r.package} "${n}" is not needed by any block`);
  return { problems, checked: live.length, marked: items.length - live.length };
}

function selfTest() {
  const fence = "```";
  const readme = (code, names = {}, before = "") => [{ package: "vercel-ai", file: "planted", text: `# x\n\n${before}${fence}ts\n${code}\n${fence}\n`, names }];
  const names = { model: 'import type { LanguageModel } from "ai"; declare const model: LanguageModel;' };
  const wide = (as) => `import { streamText } from "ai";\nconst answers = { role: "tool"${as}, content: [{ type: "tool-approval-response"${as}, approvalId: "a", approved: true }] };\nstreamText({ model, messages: [answers] });`;
  const cases = [
    ["a right block passes", readme(wide(" as const"), names), 0],
    ["a type that widens to string is found", readme(wide(""), names), 1],
    ["an option the SDK does not have is found", readme('import { streamText } from "ai";\nstreamText({ model, prompt: "x", noSuchOption: 1 });', names), 1],
    ["an export our package does not have is found", readme('import { noSuchExport } from "@silverprotocol/vercel-ai";\nnoSuchExport();'), 1],
    ["a name nobody explains is found", readme("console.log(unexplained);"), 1],
    ["broken syntax is found", readme("const = 1;"), 1],
    ["a fault beside a return of the reader's own function is found", readme("if (Math.random() > 1) return unexplained(1);"), 1],
    ["a return of the reader's own function passes", readme('import { createVercelNormalizer } from "@silverprotocol/vercel-ai";\nif (Math.random() > 1) return createVercelNormalizer();'), 0],
    ["a marked block is left out", readme("const = 1;", {}, "<!-- not a program: a shape -->\n"), 0],
    ["a mark without a reason does not count", readme("const = 1;", {}, "<!-- not a program: -->\n"), 1],
    ["a name that no block needs is found", readme("console.log(1);", names), 1],
  ];
  let bad = 0;
  for (const [title, input, want] of cases) {
    const got = check(input).problems;
    const ok = want === 0 ? got.length === 0 : got.length > 0;
    if (!ok) bad++;
    console.log(`${ok ? "✓" : "✗"} ${title}${ok ? "" : `: ${JSON.stringify(got)}`}`);
  }
  return bad;
}

if (process.argv.includes("--self-test")) process.exit(selfTest() === 0 ? 0 : 1);
const known = JSON.parse(readFileSync(join(ROOT, "scripts", "readme-names.json"), "utf8"));
const readmes = readdirSync(PACKAGES).filter((d) => existsSync(join(PACKAGES, d, "README.md"))).map((d) => ({
  package: d, file: relative(ROOT, join(PACKAGES, d, "README.md")), text: readFileSync(join(PACKAGES, d, "README.md"), "utf8"), names: known[d] ?? {},
}));
const { problems, checked, marked } = check(readmes);
for (const p of problems) console.error(`✗ ${p}`);
console.log(`${checked} code blocks in ${readmes.length} READMEs checked, ${marked} marked as no program, ${problems.length} problem${problems.length === 1 ? "" : "s"}`);
process.exit(problems.length === 0 && checked > 0 ? 0 : 1);
