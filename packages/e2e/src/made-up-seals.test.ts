/**
 * The gate for made-up seals, and the script that makes them:
 * MAKE_UP="echo-gpt7/openai echo-gpt7-resume/openai" npx vitest run --config ../../vitest.config.ts src/made-up-seals.test.ts
 * Name all the runs of one conversation together, and only after the last of them: a live run needs the real values.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { JsonValue } from "@silverprotocol/core";
import { isMadeUp, MADE_UP_NOTE, MADE_UP_SINCE, sealsIn, withMadeUpSeals } from "./made-up-seals.js";

const CORPUS = join(dirname(fileURLToPath(import.meta.url)), "..", "corpus");
const filesOf = (dir: string, fw: string): string[] => readdirSync(join(CORPUS, dir)).filter((f) => f.startsWith(`${fw}.`) && f.endsWith(".json") && f !== `${fw}.provenance.json`).map((f) => join(CORPUS, dir, f));
const read = (path: string): JsonValue => JSON.parse(readFileSync(path, "utf8")) as JsonValue;

const wanted = process.env["MAKE_UP"]?.split(/\s+/).filter((one) => one !== "") ?? [];
it.runIf(wanted.length > 0)("puts made-up values in the recordings that MAKE_UP names", () => {
  const named = wanted.map((one) => one.split("/") as [string, string]);
  const paths = named.flatMap(([dir, fw]) => filesOf(dir, fw));
  expect(paths.length).toBeGreaterThan(0);
  withMadeUpSeals(paths.map((path) => readFileSync(path, "utf8"))).forEach((text, i) => writeFileSync(paths[i]!, text));
  for (const [dir, fw] of named) {
    const path = join(CORPUS, dir, `${fw}.provenance.json`);
    const label = read(path) as { note?: string };
    if (label.note?.includes(MADE_UP_NOTE) !== true) writeFileSync(path, `${JSON.stringify({ ...label, note: label.note === undefined ? MADE_UP_NOTE : `${label.note} ${MADE_UP_NOTE}` }, null, 2)}\n`);
  }
});

describe("made-up seals", () => {
  const real = `gAAAAA${"x7Yq-Kd_9".repeat(20)}==`;
  const std = `Ep4C${"Ab+/9z".repeat(30)}`;

  it("each has the length, the letters and the end of the real one, says what it is, and is the same wherever it comes again", () => {
    const files = [{ encrypted_content: real, id: "rs_1", inner: JSON.stringify({ thoughtSignature: std }) }, { type: "reasoning.opaque", value: real, text: `not sealed ${std.slice(0, 20)}` }].map((one) => JSON.stringify(one));
    const [first, second] = withMadeUpSeals(files).map((text) => JSON.parse(text) as { [k: string]: string });
    const made = first!["encrypted_content"]!;
    expect(made).toHaveLength(real.length);
    expect(made).toMatch(/^[\w-]+==$/);
    expect(second!["value"]).toBe(made);
    const inner = (JSON.parse(first!["inner"]!) as { thoughtSignature: string }).thoughtSignature;
    expect([inner.length, isMadeUp(inner), isMadeUp(made), isMadeUp(real), made === inner]).toEqual([std.length, true, true, false, false]);
    expect([first!["id"], second!["text"]]).toEqual(["rs_1", `not sealed ${std.slice(0, 20)}`]);
    expect(withMadeUpSeals([JSON.stringify(first)])).toEqual([JSON.stringify(first)]); // once is enough
  });

  it("a recording made since then holds no real one, and its label says so", () => {
    const wrong: string[] = [];
    let seen = 0;
    for (const dir of readdirSync(CORPUS)) {
      if (!existsSync(join(CORPUS, dir)) || dir.includes(".")) continue;
      for (const label of readdirSync(join(CORPUS, dir)).filter((f) => f.endsWith(".provenance.json"))) {
        const { capturedAt, note } = read(join(CORPUS, dir, label)) as { capturedAt: string | null; note?: string };
        const seals = filesOf(dir, label.split(".")[0]!).flatMap((path) => sealsIn(read(path)));
        seen += seals.length;
        if (capturedAt === null || Date.parse(capturedAt) < Date.parse(MADE_UP_SINCE)) continue;
        if (seals.some((v) => !isMadeUp(v))) wrong.push(`${dir}/${label.split(".")[0]}: a real sealed value. See FIXTURES.md, "Sealed values of the providers"`);
        else if (seals.length > 0 && !/made up/.test(note ?? "")) wrong.push(`${dir}/${label}: the note doesn't say that the sealed values are made up`);
      }
    }
    expect(seen).toBeGreaterThan(100); // the older ones are found, so the search works
    expect(wrong).toEqual([]);
  });
});
