/**
 * Every pattern in the source of every package, against long texts. A text comes from a model, a tool or a server, and
 * a pattern that takes seconds for it stops the app's server for that long.
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const PACKAGES = join(import.meta.dirname, "..", "..");
const LITERAL = /(?<=[=(,:\s[!&|?])\/((?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])*)\/([dgimsuvy]*)(?=[\s,.;)\]:?]|$)/gm;
const COMMENT = /^\s*(?:\/\/|\*|\/\*).*$/gm;

const files = readdirSync(PACKAGES)
  .filter((name) => name !== "e2e" && existsSync(join(PACKAGES, name, "src")))
  .flatMap((name) => readdirSync(join(PACKAGES, name, "src")).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).map((f) => ({ file: `${name}/${f}`, source: readFileSync(join(PACKAGES, name, "src", f), "utf8").replace(COMMENT, "") })));
const patterns = files.flatMap(({ file, source }) =>
  [...source.matchAll(LITERAL)].flatMap(([, body, flags]) => {
    try {
      new RegExp(body!, flags);
      return [{ name: `${file} /${body}/${flags}`, body: body!, flags: flags! }];
    } catch {
      return []; // two slashes of a comment beside code
    }
  }),
);

/** The inside of each lookbehind of a pattern. */
function lookbehinds(pattern: string): string[] {
  const out: string[] = [];
  for (const { index } of pattern.matchAll(/\(\?<[=!]/g)) {
    let depth = 0;
    for (let i = index; i < pattern.length; i++) {
      if (pattern[i] === "\\") i++;
      else if (pattern[i] === "[") while (pattern[++i] !== "]" && i < pattern.length) if (pattern[i] === "\\") i++; else continue;
      else if (pattern[i] === "(") depth++;
      else if (pattern[i] === ")" && --depth === 0) {
        out.push(pattern.slice(index + 4, i));
        break;
      }
    }
  }
  return out;
}
/** A run without an end: `+`, `*` or `{3,}`, outside of a class and not escaped. */
const isOpenEnded = (inside: string): boolean => /[+*]|\{\d+,\}/.test(inside.replace(/\\./g, "x").replace(/\[[^\]]*\]/g, "x"));

/**
 * Only the clock can see whether a pattern goes back over a text again and again, and on a busy machine the clock says nothing. So
 * these run when asked for, `TIME_PATTERNS=1` with nothing else running: after a change to a pattern, and before each release.
 */
const isTimed = process.env["TIME_PATTERNS"] === "1";

describe("the patterns of every package", () => {
  it("are found", () => {
    // Each lookbehind in the source has to stand in a literal here, or in a pattern that core builds, which core's own
    // growth test runs.
    const inSource = files.filter(({ file }) => file !== "core/error-text.ts").reduce((n, { source }) => n + (source.match(/\(\?<[=!]/g)?.length ?? 0), 0);
    const inList = patterns.filter(({ name }) => !name.startsWith("core/error-text.ts")).reduce((n, { body }) => n + (body.match(/\(\?<[=!]/g)?.length ?? 0), 0);
    expect(inList).toBe(inSource);
    expect(patterns.length).toBeGreaterThan(50);
  });

  // Node 22 tries a lookbehind at each place of the text, and reads back over the whole run each time. Newer engines
  // look for what follows first, so that a test on those alone finds nothing.
  it("have no lookbehind with a run that has no end", () => {
    expect(isOpenEnded(lookbehinds("(?<=\\bagent-[\\w-]+|x)\\.jsonl")[0]!)).toBe(true);
    expect(isOpenEnded(lookbehinds("(?<=^|[^A-Za-z0-9_+*]|\\\\[nrt]|\\+|a{1,8})eyJ")[0]!)).toBe(false);
    const all = files.flatMap(({ file, source }) => lookbehinds(source).filter(isOpenEnded).map((inside) => `${file}: ${inside}`));
    expect(all).toEqual([]);
  });

  const PIECES = ["a", "A1", "-", "_", ".", ":", "/", "\\", '"', "=", ",", "&", "@", " ", "\n", "\\n", "[", "<", ">", "{", "`", "agent-", "/tasks/", "0a1b2c3d-", "Error: ", "://", "ext.", "__"];
  const FORMS = PIECES.flatMap((a) => [["", a], ...PIECES.flatMap((b) => [["", a + b], [a, b]])] as [string, string][]);
  const used = (work: () => unknown): number => {
    const from = process.cpuUsage();
    work();
    const { user, system } = process.cpuUsage(from);
    return (user + system) / 1000;
  };
  /** Far more than any good pattern takes for a quarter of a megabyte, and far less than a slow one. */
  const LIMIT = 1_500;
  const slowForms = (body: string, flags: string): string[] => {
    const pattern = new RegExp(body, flags.includes("g") || flags.includes("y") ? flags : `${flags}g`);
    const run = ([start, unit]: [string, string], length: number): void => {
      pattern.lastIndex = 0;
      (start + unit.repeat(Math.ceil(length / unit.length))).replace(pattern, "");
    };
    const slow: string[] = [];
    for (const form of FORMS) {
      const from = performance.now();
      run(form, 4_000);
      if (performance.now() - from < 0.3) continue; // the way out for nearly all of them
      if (used(() => run(form, 32_000)) > LIMIT / 4 || used(() => run(form, 256_000)) > LIMIT) slow.push(JSON.stringify(form));
      if (slow.length === 2) break;
    }
    return slow;
  };
  it.runIf(isTimed)("would find a slow one", { timeout: 120_000 }, () => {
    expect(slowForms("a+b|a+c|a+d|a+e", "").length).toBeGreaterThan(0);
  });
  it.runIf(isTimed).each(patterns)("$name", { timeout: 120_000 }, ({ body, flags }) => {
    expect(slowForms(body, flags)).toEqual([]);
  });
});
