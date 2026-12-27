/**
 * What every fixtures/<folder>/provenance.json says about the recordings beside it (FIXTURES.md, "What a
 * recording's label says"), and the check that it says it: the problems found, or an empty list.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

export const LABEL = "provenance.json";
const KINDS = ["scripted", "live", "unknown"];
/** The frameworks that wrote a recording here. A new one goes into this list. */
const FRAMEWORKS = ["@anthropic-ai/claude-agent-sdk", "@openai/agents", "@google/adk", "google-adk (Python)", "ai", "@earendil-works/pi-agent-core"];
const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const DAY = 24 * 60 * 60 * 1000;
/** A day of the calendar that has begun somewhere on earth. */
const isPastDay = (v: unknown): boolean => {
  if (!text(v) || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const at = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(at) && new Date(at).toISOString().startsWith(v) && at <= Date.now() + DAY;
};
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

/** What else a folder may hold: its label, hashes, scripts, expected results, and a thrown error kept beside its run. */
const NO_RECORDING = /^(provenance\.json|expected\.json|HASHES\.txt|.+\.mjs|.+\.(oracle|sidecar)\.json)$/;
/** Everything else in a folder, subfolders included, is a recording. */
const recordingsIn = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((f) => !f.isDirectory())
    .map((f) => relative(dir, join(f.parentPath, f.name)).split(sep).join("/"))
    .filter((f) => !NO_RECORDING.test(f))
    .sort();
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
    if (!FRAMEWORKS.includes(g["framework"] as string)) say(`\`framework\` is none of ${FRAMEWORKS.join(", ")}`);
    const versions = Array.isArray(g["frameworkVersion"]) ? g["frameworkVersion"] : [g["frameworkVersion"]];
    if (versions.length === 0 || !versions.every((v) => text(v) && VERSION.test(v))) say("`frameworkVersion` is not a version such as 1.2.3, or a list of them");
    if (!isPastDay(g["date"])) say("`date` is no past day, written YYYY-MM-DD");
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
