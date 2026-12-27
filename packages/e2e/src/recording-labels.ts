/**
 * What every fixtures/<folder>/provenance.json says about the recordings beside it (FIXTURES.md, "What a
 * recording's label says"), and the check that it says it: the problems found, or an empty list.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const LABEL = "provenance.json";
const KINDS = ["scripted", "live", "unknown"];
const MEMBERS = ["files", "filesHash", "kind", "framework", "frameworkVersion", "model", "date", "script", "note", "knownFaults"];
const sha = (...parts: (string | Buffer)[]): string => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest("hex").slice(0, 16);
};
type Obj = { [k: string]: unknown };
const obj = (v: unknown): Obj | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : undefined);
const text = (v: unknown): v is string => typeof v === "string" && v !== "";
const texts = (v: unknown): v is string[] => Array.isArray(v) && v.every(text);
const oneOrMore = (v: unknown): boolean => text(v) || (texts(v) && v.length > 0);

/** The recordings of a folder. Expected results, and a thrown error kept beside its run, are no recordings. */
export const recordingsIn = (dir: string): string[] =>
  readdirSync(dir).filter((f) => f.endsWith(".json") && f !== LABEL && f !== "expected.json" && !/\.(oracle|sidecar)\.json$/.test(f)).sort();
const matches = (pattern: string, file: string): boolean =>
  new RegExp(`^${pattern.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(file);

/** `e2e` is the folder that script paths start from. */
export function labelProblems(dir: string, e2e: string): string[] {
  const path = join(dir, LABEL);
  if (!existsSync(path)) return [`no ${LABEL}`];
  let groups: unknown;
  try {
    groups = obj(JSON.parse(readFileSync(path, "utf8")))?.["recordings"];
  } catch {
    return [`${LABEL} is not JSON`];
  }
  if (!Array.isArray(groups) || groups.length === 0) return ["`recordings` is not a list with entries"];
  const problems: string[] = [];
  const files = recordingsIn(dir);
  const labelled = files.map(() => 0);
  groups.forEach((group: unknown, i) => {
    const say = (what: string) => problems.push(`recordings[${i}]: ${what}`);
    const g = obj(group);
    if (g === undefined) return say("is not an object");
    for (const k of Object.keys(g)) if (!MEMBERS.includes(k)) say(`has the unknown member ${k}`);

    const patterns = g["files"];
    if (!texts(patterns) || patterns.length === 0) say("`files` names no file");
    else {
      for (const p of patterns) if (!files.some((f) => matches(p, f))) say(`no recording is called ${p}`);
      const mine = files.filter((f, at) => patterns.some((p) => matches(p, f)) && (labelled[at]!++, true));
      const now = sha(...mine.flatMap((f) => [`${f}\n`, readFileSync(join(dir, f)), "\n"]));
      if (g["filesHash"] !== now) say(`the recordings are not the ones the label was written for: check every member, then set \`filesHash\` to ${now}`);
    }

    const kind = g["kind"];
    if (!KINDS.includes(kind as string)) say(`\`kind\` is none of ${KINDS.join(", ")}`);
    if (!text(g["framework"])) say("`framework` is missing");
    if (!oneOrMore(g["frameworkVersion"])) say("`frameworkVersion` is missing");
    if (!text(g["date"]) || !/^\d{4}-\d{2}-\d{2}$/.test(g["date"])) say("`date` is not YYYY-MM-DD");
    if (!texts(g["knownFaults"])) say("`knownFaults` is not a list of sentences");
    if (kind === "scripted" && g["model"] !== null) say("a scripted recording has no model: `model` is null");
    if (kind === "live" && !oneOrMore(g["model"])) say("a live recording names its model");
    if (kind === "unknown" && !text(g["note"])) say("a recording of unknown origin says in `note` what is not known");

    if (g["script"] === null) {
      if (kind === "scripted" && !text(g["note"])) say("a scripted recording without its script says in `note` where the script is");
      return;
    }
    const script = obj(g["script"]);
    const hashes = Object.entries(obj(script?.["files"]) ?? {});
    if (hashes.length === 0) return say("`script` names no file");
    let same = true;
    for (const [name, hash] of hashes) {
      if (!existsSync(join(e2e, name))) say(`there is no script ${name}`);
      else if (sha(readFileSync(join(e2e, name))) !== hash) same = false;
    }
    if (script!["changedSince"] !== !same)
      say(same ? "the script is as it was: `changedSince` is false" : "the script has changed: run it again and label the new recordings, or keep them and set `changedSince` to true");
  });
  files.forEach((f, at) => {
    if (labelled[at] !== 1) problems.push(`${f} is in ${labelled[at]} entries, not in one`);
  });
  return problems;
}
