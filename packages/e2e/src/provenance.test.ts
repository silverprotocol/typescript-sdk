/**
 * provenance.test.ts — the growth-guard for unlabeled corpora.
 *
 * Two suites:
 *   1. `isProvenanceKind` unit tests.
 *   2. The growth-guard itself: every `corpus/*​/*.native.json` MUST have a
 *      sibling `<same-stem>.provenance.json` with a valid `kind`. Walks the
 *      REAL corpus/ directory (no fixture list to keep in sync — any future
 *      native cassette, from this task or any later one, is covered
 *      automatically the moment it's committed).
 */
import { afterEach, describe, expect, it } from "vitest";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonValue } from "@silverprotocol/core";
import { captureDir } from "./capture-cli.js";
import { isProvenanceKind } from "./provenance.js";
import { LABEL, labelProblems } from "./recording-labels.js";
import { Scenario } from "./scenario.js";

const CORPUS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "corpus");

describe("isProvenanceKind", () => {
  it("accepts \"capture\"", () => {
    expect(isProvenanceKind("capture")).toBe(true);
  });

  it("accepts \"capture-invented\"", () => {
    expect(isProvenanceKind("capture-invented")).toBe(true);
  });

  it("accepts \"fixture\"", () => {
    expect(isProvenanceKind("fixture")).toBe(true);
  });

  it("rejects any other string", () => {
    expect(isProvenanceKind("live")).toBe(false);
    expect(isProvenanceKind("")).toBe(false);
  });

  it("rejects non-string values", () => {
    expect(isProvenanceKind(null)).toBe(false);
    expect(isProvenanceKind(undefined)).toBe(false);
    expect(isProvenanceKind(42)).toBe(false);
    expect(isProvenanceKind({ kind: "capture" })).toBe(false);
  });
});

// ─── the growth-guard ─────────────────────────────────────────────────────

/** Every `<scenario>/<framework>.native.json` under corpus/, discovered by
 *  walking the real directory tree (not a hardcoded list). */
async function findNativeCassettes(): Promise<{ scenario: string; framework: string; path: string }[]> {
  const out: { scenario: string; framework: string; path: string }[] = [];
  const scenarioDirs = await readdir(CORPUS_ROOT, { withFileTypes: true });
  for (const dirent of scenarioDirs) {
    if (!dirent.isDirectory()) continue;
    const scenario = dirent.name;
    const scenarioDir = join(CORPUS_ROOT, scenario);
    const files = await readdir(scenarioDir, { withFileTypes: true });
    for (const file of files) {
      if (!file.isFile()) continue;
      const match = /^(.+)\.native\.json$/.exec(file.name);
      if (!match) continue;
      out.push({ scenario, framework: match[1] ?? "", path: join(scenarioDir, file.name) });
    }
  }
  return out;
}

describe("provenance growth-guard — every native cassette has a valid sidecar", () => {
  it("finds at least one native cassette (non-vacuity — the walk itself works)", async () => {
    const cassettes = await findNativeCassettes();
    expect(cassettes.length).toBeGreaterThan(0);
  });

  it("EVERY corpus/*/*.native.json has a sibling *.provenance.json with a valid kind", async () => {
    const cassettes = await findNativeCassettes();
    const failures: string[] = [];

    for (const { scenario, framework, path } of cassettes) {
      const sidecarPath = path.replace(/\.native\.json$/, ".provenance.json");
      let raw: string;
      try {
        raw = await readFile(sidecarPath, "utf8");
      } catch {
        failures.push(`${scenario}/${framework}: MISSING sidecar at ${sidecarPath}`);
        continue;
      }

      let parsed: JsonValue;
      try {
        parsed = JSON.parse(raw) as JsonValue;
      } catch {
        failures.push(`${scenario}/${framework}: sidecar is not valid JSON (${sidecarPath})`);
        continue;
      }

      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        failures.push(`${scenario}/${framework}: sidecar is not a JSON object (${sidecarPath})`);
        continue;
      }

      const kind = parsed["kind"];
      if (!isProvenanceKind(kind)) {
        failures.push(
          `${scenario}/${framework}: sidecar has an invalid "kind" (${JSON.stringify(kind)}) at ${sidecarPath}`,
        );
      }
    }

    expect(failures, failures.join("\n")).toEqual([]);
  });

  it("a recording with invented content says after which run it was made and what is invented; every run with a web search is one", () => {
    const labels = readdirSync(CORPUS_ROOT).flatMap((scenario) =>
      readdirSync(join(CORPUS_ROOT, scenario)).filter((f) => f.endsWith(".provenance.json")).map((f) => ({ at: `${scenario}/${f}`, scenario, label: JSON.parse(readFileSync(join(CORPUS_ROOT, scenario, f), "utf8")) as { kind: string; capturedAt: string | null; note?: string } })),
    );
    const invented = labels.filter(({ label }) => label.kind === "capture-invented");
    expect(invented.length).toBeGreaterThan(0);
    for (const { at, label } of invented) {
      expect(label.capturedAt, at).toMatch(/^\d{4}-\d\d-\d\dT/); // the run that gave the shape
      expect(label.note, at).toMatch(/^made up after a live run: .+ are invented\./);
    }
    for (const { at, label } of labels) if (label.kind === "capture") expect(label.note ?? "", at).not.toMatch(/invented|made up after/);
    const searches = labels.filter(({ scenario }) => {
      try {
        return captureDir(Scenario.parse(JSON.parse(readFileSync(join(CORPUS_ROOT, "..", "scenarios", scenario, "scenario.json"), "utf8")))) !== join(CORPUS_ROOT, scenario);
      } catch {
        return false; // no scenario file: hand-made
      }
    });
    expect(searches.map(({ at }) => at).sort()).toEqual(invented.map(({ at }) => at).sort());
  });
});

describe("every fixtures folder says where its recordings come from", () => {
  const E2E = join(CORPUS_ROOT, "..");
  const FIXTURES = join(E2E, "fixtures");
  const folders = readdirSync(FIXTURES);

  it("there are folders to check", () => expect(folders.length).toBeGreaterThan(20));
  it.each(folders)("%s", (folder) => expect(labelProblems(join(FIXTURES, folder), E2E)).toEqual([]));

  // Controls: a copy of a real folder with one thing wrong is refused, and the copy itself is not.
  type Group = { [k: string]: unknown };
  let copy: string | undefined;
  afterEach(() => {
    if (copy !== undefined) rmSync(copy, { recursive: true });
    copy = undefined;
  });
  const refused = (folder: string, change: (group: Group, dir: string, all: Group[]) => void): string[] => {
    copy = mkdtempSync(join(tmpdir(), "labels-"));
    cpSync(join(FIXTURES, folder), copy, { recursive: true });
    const label = JSON.parse(readFileSync(join(copy, LABEL), "utf8")) as { recordings: Group[] };
    change(label.recordings[0]!, copy, label.recordings);
    writeFileSync(join(copy, LABEL), JSON.stringify(label));
    return labelProblems(copy, E2E);
  };
  const SCRIPTED = "openai-handoff", LIVE = "adk-resume", RUN = "two-transfers-first-fails.native.json";

  it("control: an unchanged copy passes", () => {
    expect(refused(SCRIPTED, () => {})).toEqual([]);
    expect(refused(LIVE, () => {})).toEqual([]);
  });
  it.each<[string, string, string, (group: Group, dir: string, all: Group[]) => void]>([
    ["a kind that is none of the three", SCRIPTED, "`kind` is none of", (g) => (g["kind"] = "capture")],
    ["a scripted recording that names a model", SCRIPTED, "has no model", (g) => (g["model"] = "gpt-x")],
    ["a live recording that names none", LIVE, "names its model", (g) => (g["model"] = null)],
    ["a script that has changed", SCRIPTED, "the script has changed", (g) => ((g["script"] as Group)["files"] = { "src/openai-handoff-fixtures.gen.test.ts": "0" })],
    ["a script that has not", SCRIPTED, "the script is as it was", (g) => ((g["script"] as Group)["changedSince"] = true)],
    ["a script that does not exist", SCRIPTED, "there is no script", (g) => ((g["script"] as Group)["files"] = { "src/none.ts": "0" })],
    ["a scripted recording without a script or a note", SCRIPTED, "where the script is", (g) => (g["script"] = null)],
    ["an unknown origin without a note", SCRIPTED, "what is not known", (g) => (g["kind"] = "unknown")],
    ["a recording written again under its old label", SCRIPTED, "not the ones the label was written for", (_g, dir) => writeFileSync(join(dir, RUN), "[]")],
    ["a recording that no entry names", SCRIPTED, "is in 0 entries", (g, dir) => (copyFileSync(join(dir, RUN), join(dir, "new.native.json")), (g["files"] = [RUN]))],
    ["a recording in two entries", SCRIPTED, "is in 2 entries", (g, _dir, all) => all.push({ ...g })],
    ["a name without a recording", SCRIPTED, "no recording is called gone.json", (g) => (g["files"] = ["*", "gone.json"])],
    ["a day that is no day", SCRIPTED, "no past day", (g) => (g["date"] = "December")],
    ["a day that no calendar has", SCRIPTED, "no past day", (g) => (g["date"] = "2026-99-99")],
    ["the 31st of a month with 30 days", SCRIPTED, "no past day", (g) => (g["date"] = "2026-11-31")],
    ["a day to come", SCRIPTED, "no past day", (g) => (g["date"] = "2999-01-01")],
    ["a version that is no version", SCRIPTED, "not a version", (g) => (g["frameworkVersion"] = "latest")],
    ["a misspelt framework", SCRIPTED, "`framework` is none of", (g) => (g["framework"] = "@openai/agent")],
    ["a recording in a subfolder", SCRIPTED, "sub/new.native.json is in 0 entries", (g, dir) => (mkdirSync(join(dir, "sub")), copyFileSync(join(dir, RUN), join(dir, "sub", "new.native.json")), (g["files"] = [RUN]))],
    ["a recording of another file type", SCRIPTED, "new.jsonl is in 0 entries", (g, dir) => (copyFileSync(join(dir, RUN), join(dir, "new.jsonl")), (g["files"] = [RUN]))],
    ["a missing list of known faults", SCRIPTED, "`knownFaults`", (g) => delete g["knownFaults"]],
    ["a misspelt member", SCRIPTED, "unknown member modell", (g) => (g["modell"] = null)],
    ["an empty list", SCRIPTED, "not a list with entries", (_g, _dir, all) => all.splice(0)],
  ])("control: %s is refused", (_name, folder, says, change) => {
    const problems = refused(folder, change);
    expect(problems.filter((p) => p.includes(says)), problems.join("\n")).toHaveLength(1);
  });
  it("control: a folder without a label is refused", () => {
    expect(refused(SCRIPTED, () => {})).toEqual([]);
    rmSync(join(copy!, LABEL));
    expect(labelProblems(copy!, E2E)).toEqual([`no ${LABEL}`]);
  });

  it("nothing scripted is in the corpus: a sidecar there has no such kind", () => {
    expect(isProvenanceKind("scripted")).toBe(false);
  });
});
