#!/usr/bin/env node
/**
 * No file holds a whole key of a known form, tests and recordings included. A made-up one looks like a real one to a host that
 * reads every commit of a push, and it refuses the push. Write it in two parts: `sk-proj-${"Fa7ke".repeat(8)}`.
 *
 *   node scripts/check-key-forms.mjs                 the files that git knows, as they stand here
 *   node scripts/check-key-forms.mjs <base>..<head>  each line that a commit of the range adds
 *   node scripts/check-key-forms.mjs --write         writes the list of those that were public before this check
 *   node scripts/check-key-forms.mjs --self-test
 *
 * It names the file, the line and the form, never the value.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const LIST = join(import.meta.dirname, "key-forms-known.json");
const FORMS = {
  "openai": /sk-(?:proj|svcacct|admin|None)-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}|(?<![A-Za-z0-9_-])sk-[A-Za-z0-9]{32,}/g,
  "anthropic": /sk-ant-[a-z]+\d+-[A-Za-z0-9_-]{20,}/g,
  "google": /AIza[0-9A-Za-z_-]{35}|ya29\.[0-9A-Za-z_-]{20,}|GOCSPX-[0-9A-Za-z_-]{20,}/g,
  "github": /gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,}/g,
  "aws": /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])/g,
  "slack": /xox[abeprs]-[0-9A-Za-z-]{20,}|hooks\.slack\.com\/services\/T\w+\/B\w+\/\w{20,}/g,
  "stripe": /(?<![A-Za-z0-9])[sr]k_(?:live|test)_[0-9A-Za-z]{20,}/g,
  "npm": /npm_[A-Za-z0-9]{36}/g,
  "gitlab": /glpat-[\w-]{20,}/g,
  "hugging face": /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,}/g,
  "sendgrid": /SG\.[\w-]{16,}\.[\w-]{20,}/g,
  "groq": /gsk_[A-Za-z0-9]{40,}/g,
  "xai": /xai-[A-Za-z0-9]{40,}/g,
  "perplexity": /pplx-[A-Za-z0-9]{40,}/g,
  "private key": /-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----(?:\\n|\s)*[A-Za-z0-9+/=]{40,}/g,
};
const hashOf = (value) => createHash("sha256").update(value).digest("hex").slice(0, 16);
export function* formsIn(text) {
  for (const [form, shape] of Object.entries(FORMS)) for (const { 0: value, index } of text.matchAll(shape)) yield { form, index, hash: hashOf(value) };
}
const git = (...args) => execFileSync("git", args, { cwd: ROOT, maxBuffer: 2 ** 31 - 1 });

function* inFiles() {
  for (const file of git("ls-files", "-z", "--cached", "--others", "--exclude-standard").toString().split("\0")) {
    const path = join(ROOT, file);
    if (file === "" || !existsSync(path) || !lstatSync(path).isFile()) continue;
    const text = readFileSync(path, "latin1");
    for (const one of formsIn(text)) yield { ...one, at: `${file}:${text.slice(0, one.index).split("\n").length}` };
  }
}
function* inCommits(range) {
  for (const commit of git("rev-list", "--reverse", range).toString().split("\n").filter(Boolean)) {
    // `-m`: a merge is read against each parent.
    let [file, line] = ["", 0];
    for (const row of git("show", "--format=%B", "-m", "-U0", "--no-renames", "--no-ext-diff", "--text", commit).toString("latin1").split("\n")) {
      if (row.startsWith("+++ ")) file = row.slice(6);
      else if (row.startsWith("@@")) line = Number(/\+(\d+)/.exec(row)[1]);
      else {
        for (const one of formsIn(row)) if (!row.startsWith("-")) yield { ...one, at: `${commit.slice(0, 9)} ${file}:${line}` };
        if (row.startsWith("+")) line++;
      }
    }
  }
}

const [arg] = process.argv.slice(2);
if (arg === "--self-test") {
  const made = { openai: `sk-proj-${"Ab3".repeat(10)}`, anthropic: `sk-ant-api03-${"Ab3".repeat(20)}`, google: `AIza${"Ab3dE".repeat(7)}`, github: `ghp_${"Ab3".repeat(12)}`, aws: `AKIA${"FA7K".repeat(4)}`, slack: `xoxb-${"123-abc-".repeat(4)}`, stripe: `sk_${"live"}_${"Ab3".repeat(8)}`, npm: `npm_${"Ab3".repeat(12)}`, "private key": `-----BEGIN ${"PRIVATE"} KEY-----\n${"Ab3d".repeat(12)}` };
  const wrong = Object.entries(made).filter(([form, value]) => ![...formsIn(`x "${value}" y`)].some((one) => one.form === form)).map(([form]) => `${form} not found`);
  for (const plain of ["sk-proj-", "a task-force-of-many-people-in-one-place", `AKIA${"abcd".repeat(4)}`, "-----BEGIN PRIVATE KEY-----", "users_pk_created_at_2024_01_and_more_words"]) if ([...formsIn(plain)].length > 0) wrong.push(`${plain} is no key`);
  console.log(wrong.length === 0 ? "✓ self-test" : `✗ ${wrong.join(", ")}`);
  process.exit(wrong.length === 0 ? 0 : 1);
}
const found = [...(arg !== undefined && arg !== "--write" ? inCommits(arg) : inFiles())];
if (arg === "--write") {
  writeFileSync(LIST, `${JSON.stringify([...new Set(found.map(({ hash }) => hash))].sort(), null, 2)}\n`);
  console.log(`${found.length} places written`);
  process.exit(0);
}
const known = new Set(JSON.parse(readFileSync(LIST, "utf8")));
const fresh = found.filter(({ hash }) => !known.has(hash));
for (const { at, form } of fresh) console.log(`✗ ${at}: a whole key of the form "${form}". Write it in two parts.`);
console.log(`${found.length} places with a known form, ${fresh.length} new`);
process.exit(fresh.length === 0 ? 0 : 1);
