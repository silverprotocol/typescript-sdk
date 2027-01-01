// render-mapping.mjs: reads a package's mapping.json, checks its form, and writes MAPPING.md from it.
//   node scripts/render-mapping.mjs [--check | --release] <package folder> …
// The JSON is what a package declares and what the tests read. The page is for people and is never edited by hand.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** `a.b[].c`, `_meta["x/y"].z`: a name, `[]` for every entry of a list, `["…"]` for a key that is no plain name, `.*` for every key. */
export function parsePath(text) {
  const out = [];
  const token = /\.?([A-Za-z_$][\w$-]*)|\["([^"]+)"\]|(\[\])|\.(\*)/y;
  while (token.lastIndex < text.length) {
    const at = token.lastIndex;
    const m = token.exec(text);
    if (m === null) throw new Error(`no member path: ${text} (at ${at})`);
    out.push(m[1] ?? m[2] ?? (m[3] ? "[]" : "*"));
  }
  if (out.length === 0) throw new Error("an empty member path");
  return out;
}

/** A member that goes out, or a named set of members (`sets`) at a place of the object. */
const members = (v) => member(v) || record({ set: text, at: maybe(member) })(v);
const pattern = (v) => { try { return text(v) && new RegExp(v) instanceof RegExp; } catch { return false; } };
/** The name by which a sample (mapping-samples.json, beside the tests) belongs to an entry. */
const id = (v) => typeof v === "string" && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(v);
/** One word: the string at the member that `kinds` names. Two with a slash: the strings at two such members, in order.
 *  In <>: a name from the framework's types, which no recording holds. */
const native = (v) => typeof v === "string" && /^(<[A-Za-z][\w.]*>|[^\s/<>]+(\/[^\s/<>]+)?)$/.test(v);
const text = (v) => typeof v === "string" && v.trim() !== "";
const member = (v) => text(v) && parsePath(v).length > 0;
const place = (v) => Array.isArray(v) && v.length === 2 && text(v[0]) && member(v[1]);
const list = (each, min = 1) => (v) => Array.isArray(v) && v.length >= min && v.every(each);
const oneOf = (...names) => (v) => names.includes(v);
const maybe = (check) => Object.assign((v) => v === undefined || check(v), { optional: true });
const record = (shape) => (v) => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  return Object.keys(v).every((k) => k in shape) && Object.entries(shape).every(([k, check]) => check(v[k]));
};
/** `within`: the event or object that holds the `native`, where one word means two things in a framework. */
/** Other spellings of the same `native` and `member`: one entry stands for all of them. */
const alsoSpelled = maybe(list(record({ native: maybe(native), member: maybe(member) })));
const instead = (v) => v === undefined || record({ fixed: text })(v) || record({ says: text })(v);

/** The members of every entry. A name that is not here is a mistake: a list that a test reads must not hold an unread word. */
export const SHAPES = {
  // The kind is the string in `member`, or (byMemberName) the name of the member that is there; then `known` says which ones.
  kinds: (v) => record({ id, native, within: maybe(text), member: maybe(member), orMember: maybe(member), byMemberName: maybe(oneOf(true)), unit: oneOf("event", "part"), known: maybe(list(text)), alsoSpelled })(v) && (v.byMemberName ? v.known !== undefined && v.member === undefined : v.member !== undefined),
  values: record({ native, within: maybe(text), member, goesTo: place, alsoSpelled }),
  carried: (v) =>
    record({ id, native, within: maybe(text), member: maybe(member), position: maybe(member), in: place, alsoIn: maybe(list(place)), frameKind: maybe(text), members: maybe(list(members)), plain: maybe(list(member)), except: maybe(text), author: maybe(oneOf("app", "tool", "model")), alsoSpelled, note: maybe(text) })(v) && !(v.member && v.position) && (v.plain ?? []).every((one) => v.members?.includes(one)),
  notCarried: (v) => record({ id, native, within: maybe(text), member: maybe(member), position: maybe(member), why: text, goesBack: maybe(oneOf(true)), providers: maybe(list(text)), known: maybe(oneOf("recorded", "source")), readAt: maybe(text), alsoSpelled, note: maybe(text) })(v) && !(v.member && v.position) && (v.goesBack ? v.known !== undefined && v.readAt !== undefined : v.providers === undefined),
  onRequest: record({
    id, option: text, native, within: maybe(text), member: maybe(member), position: maybe(member), named: maybe(pattern), holds: oneOf("text", "number", "object", "boolean"), needs: maybe(list(text)), what: text,
    places: list(record({ at: place, instead, when: maybe(text) })), alsoSpelled,
    onlyThen: maybe(list((one) => text(one) || record({ event: text, kind: text })(one))), leavesWithIt: maybe(list(place)), alsoFrom: maybe(list(text)),
  }),
  // `providers` read it back; `anyName`: it counts under every provider's name.
  goesBack: record({ id, places: list(place), name: maybe(text), providers: maybe(list(text)), anyName: maybe(oneOf(true)), except: maybe(text), known: oneOf("recorded", "source"), readAt: text }),
  // `keeps`: the object stays with these members. `keyBegins` with `depth`: every key that begins so. `sign`: the event that says it.
  omissions: (v) => record({ item: text, what: text, at: maybe(list(place)), notAt: maybe(list(place)), keeps: maybe(list(text)), keyBegins: maybe(text), depth: maybe(oneOf("top", "any")), sign: maybe(place) })(v) && (v.keyBegins === undefined) === (v.depth === undefined),
  failures: record({ id, kind: text, native: maybe(native), within: maybe(text), member: maybe(member), places: maybe(list(place)), alsoSpelled, when: maybe(text), readAt: maybe(text), byDefault: maybe(oneOf("request", "tool", "own words", "app's words", "tool's words", "framework sentence")), none: maybe(oneOf(true)) }),
  ownWords: record({ text, when: text }),
  // `varies`: the sentence is not whole. A number stands at `<number>` in it, or the app's own words follow it.
  sentences: (v) => record({ text, readAt: text, at: list(place), varies: maybe(oneOf("number", "then own words")) })(v) && (v.varies === "number") === v.text.includes("<number>"),
  removed: text,
  // `do`: what an app does about it. A limit without an action only describes an opening.
  notReached: record({ at: place, why: text, do: text }),
};
const LISTS = Object.keys(SHAPES);

/** What is wrong with the file, in words; an empty list is a good file. */
export function problems(data) {
  const out = [];
  for (const key of Object.keys(data)) if (!["form", "framework", "readAt", "errorTextOption", "sets", "underReview", ...LISTS].includes(key)) out.push(`unknown list: ${key}`);
  if (data.form !== 1) out.push("form is not 1");
  if (!text(data.framework) || !text(data.readAt)) out.push("framework and readAt are needed");
  if (!text(data.errorTextOption)) out.push("errorTextOption is needed");
  if (data.underReview !== undefined && !list(text, 0)(data.underReview)) out.push("underReview is a list of sentences");
  if (data.sets !== undefined && !(typeof data.sets === "object" && data.sets !== null && Object.values(data.sets).every(list(members)))) out.push("sets: each name stands for a list of members");
  for (const name of LISTS) {
    if (!Array.isArray(data[name])) { out.push(`${name} is missing; write [] where there is none`); continue; }
    data[name].forEach((entry, i) => {
      let good = false;
      try { good = SHAPES[name](entry); } catch (error) { out.push(`${name}[${i}]: ${error.message}`); return; }
      if (!good) out.push(`${name}[${i}] does not have the form: ${JSON.stringify(entry).slice(0, 120)}`);
    });
  }
  if (out.length > 0) return out;

  const names = [];
  for (const name of LISTS) for (const e of data[name]) if (e.id !== undefined) names.push(e.id);
  for (const one of names.filter((x, i) => names.indexOf(x) !== i)) out.push(`the id ${one} is there twice`);
  const key = (e) => `${e.within ? `${e.within}: ` : ""}${e.native} ${e.member ?? ""}`;
  const ids = (e) => [key(e), ...(e.alsoSpelled ?? []).map((also) => key({ ...e, ...also }))];
  const dropped = new Set(data.notCarried.filter((e) => e.position === undefined).flatMap(ids));
  for (const e of data.carried) if (e.position === undefined) for (const one of ids(e)) if (dropped.has(one)) out.push(`on both lists: ${one}`);
  for (const name of ["carried", "notCarried", "goesBack", "kinds"]) {
    const seen = new Set();
    for (const e of data[name])
      for (const one of name === "goesBack" ? [""] : ids(e)) {
        const whole = JSON.stringify(name === "goesBack" ? [e.places, e.name, e.providers] : name === "carried" ? [one, e.position, e.in] : [one, e.position]);
        if (seen.has(whole)) out.push(`${name}: twice ${whole}`);
        seen.add(whole);
      }
  }
  // A set can hold other sets with their places.
  const setsIn = (list) => (list ?? []).flatMap((one) => (typeof one === "string" ? [] : [one.set]));
  const used = new Set();
  const follow = (name, above) => {
    if (above.includes(name)) { out.push(`a set holds itself: ${[...above, name].join(" > ")}`); return; }
    if (data.sets?.[name] === undefined) { out.push(`no such set: ${name}`); return; }
    used.add(name);
    for (const one of setsIn(data.sets[name])) follow(one, [...above, name]);
  };
  for (const e of data.carried) for (const one of setsIn(e.members)) follow(one, []);
  for (const one of Object.keys(data.sets ?? {})) if (!used.has(one)) out.push(`nobody uses the set ${one}`);
  const back = new Set(data.goesBack.flatMap((e) => e.places.map((p) => JSON.stringify(p))));
  for (const e of data.onRequest) for (const p of e.places) if (back.has(JSON.stringify(p.at))) out.push(`goes back and is on request: ${p.at.join(" ")}`);
  const closes = /^(outcome|outcome\.type|finishReason|code|\*)$|Tokens$|(^|[.\]])cumulative$/;
  for (const e of data.onRequest) {
    for (const p of e.places) if (closes.test(p.at[1])) out.push(`never on request: ${p.at.join(" ")}`);
    for (const event of (e.onlyThen ?? []).map((one) => one.event ?? one)) if (!/^ext\.[a-z0-9-]+\../.test(event)) out.push(`only an ext event can depend on an option: ${event}`);
  }
  for (const e of data.failures) if (e.none ? e.member || e.places || e.byDefault : !(e.native && e.member && e.places && e.byDefault)) out.push(`failures: "${e.kind}" is "none", or it has native, member, places and byDefault`);
  return out;
}

const code = (s) => (s.includes("`") ? `\`\` ${s} \`\`` : `\`${s}\``);
const named = (list) => list.map((one) => (typeof one === "string" ? code(one) : `${one.at === undefined ? "" : `${code(one.at)} with `}the set “${one.set}”`)).join(", ");
const at = ([event, path]) => `${code(event)} ${code(path)}`;
const cell = (s) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
const table = (head, rows, none) => (rows.length === 0 ? `None${none ? `: ${none}` : ""}.\n` : `| ${head.join(" | ")} |\n| ${head.map(() => "---").join(" | ")} |\n${rows.map((row) => `| ${row.map(cell).join(" | ")} |`).join("\n")}\n`);
const from = (e) => `${code(e.native.replace(/^<|>$/g, ""))}${e.within ? ` in ${code(e.within)}` : ""}${e.member ? ` ${code(e.member)}` : e.position ? `, everything in ${code(e.position)}` : ""}${(e.alsoSpelled ?? []).map((also) => `, also ${Object.values(also).map(code).join(" ")}`).join("")}`;
const AUTHOR = { app: "Your app wrote it, so it goes out whole.", tool: "The tool wrote it, so it goes out whole.", model: "The model wrote it, so it goes out whole." };
const FIXED = { request: "“The request failed. Details are not shown.”", tool: "“The tool call failed. Details are not shown.”", "own words": "this package's own words, below", "app's words": "your app's own words", "tool's words": "the words of the tool or the program, without known forms of keys", "framework sentence": "the framework's sentence, below" };

/** The same table for MAPPING.md and for a README that has the marks "what goes back". */
export const renderBack = (d) =>
  table(["Name", "Read back by", "In our events", "Known from"], [
    ...d.goesBack.map((e) => [e.name ? code(e.name) : "", `${e.providers ? e.providers.join(", ") : "every provider"}${e.anyName ? "; it counts under any provider's name" : ""}`, `sent: ${e.places.map(at).join(", ")}${e.except ? `. Not sent: ${e.except}` : ""}`, `${e.known}, ${e.readAt}`]),
    ...d.notCarried.filter((e) => e.goesBack).map((e) => [code(e.member ?? e.position ?? e.native), e.providers ? e.providers.join(", ") : "every provider", `**not sent** (on ${code(e.native)})`, `${e.known}, ${e.readAt}`]),
  ]);

/** One row for all entries with the same reason; the members of one native stand together. */
function sameReason(list) {
  const rows = new Map();
  for (const e of list) {
    const reason = JSON.stringify([e.why, e.goesBack, e.note]);
    if (!rows.has(reason)) rows.set(reason, []);
    rows.get(reason).push(e);
  }
  return [...rows.values()].map((some) => {
    const natives = new Map();
    for (const e of some) {
      const plain = e.member !== undefined && e.alsoSpelled === undefined;
      const key = plain ? JSON.stringify([e.native, e.within]) : JSON.stringify(e);
      if (natives.has(key)) natives.set(key, `${natives.get(key)}, ${code(e.member)}`);
      else natives.set(key, from(e));
    }
    return { what: [...natives.values()].join("; "), e: some[0] };
  });
}

/** The rows of section 3. Entries of one native that differ only in their member, and in the same last name of their place, stand in one row. */
function requestRows(list) {
  const otherwise = (e, p) => p.instead?.fixed ? `“${p.instead.fixed}”` : (p.instead?.says ?? (e.onlyThen?.some((one) => (one.event ?? one) === p.at[0]) ? "no such event" : "nothing"));
  const groups = new Map();
  for (const e of list) {
    const last = e.member?.split(".").at(-1);
    const path = e.places[0].at[1];
    const alike = e.places.length === 1 && last !== undefined && path.endsWith(`.${last}`) && e.alsoSpelled === undefined;
    const key = alike ? JSON.stringify([{ ...e, id: 0, member: 0, holds: 0, places: 0 }, e.places[0].at[0], path.slice(0, -last.length), { ...e.places[0], at: 0 }]) : e.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  return [...groups.values()].flatMap((some) => {
    const e = some[0];
    const what = [
      `${e.what} (${from(e)}${some.slice(1).map((one) => `, ${code(one.member)}`).join("")})`,
      e.alsoFrom ? `The same kind of data can still go out, option or not: ${e.alsoFrom.join("; ")}.` : "",
      e.leavesWithIt ? `Without it these leave too: ${e.leavesWithIt.map(at).join(", ")}.` : "",
    ].filter(Boolean).join(" ");
    return e.places.map((p, i) => [
      i === 0 ? `${code(e.option)}${e.needs ? `, with ${e.needs.map(code).join(", ")}` : ""}` : "",
      i === 0 ? what : "",
      `${at(p.at)}${some.slice(1).map((one) => `, ${code(one.places[0].at[1])}`).join("")}${p.when ? `, ${p.when}` : ""}`,
      otherwise(e, p),
    ]);
  });
}

export function render(data, name) {
  const d = data;
  const goesTo = (e) => [[e.in, ...(e.alsoIn ?? [])].map(at).join(", "), e.frameKind ? `Its \`kind\` is ${code(e.frameKind)}` : "", e.members ? `Of its members: ${named(e.members)}` : "", e.plain ? `Only as a plain value: ${e.plain.map(code).join(", ")}` : "", e.except ? `Not sent: ${e.except}` : "", e.author ? AUTHOR[e.author] : "", e.note ?? ""].filter(Boolean).join(". ").replace(/\.\. /g, ". ");
  return `<!-- Written by scripts/render-mapping.mjs from mapping.json. Don't edit this page. -->
# What ${name} does with what it gets

For ${d.framework}, read at version ${d.readAt}. The [README](./README.md) says what your app has to do;
this page is the full list behind it. Programs can read the same in \`mapping.json\`.

This list is checked against the framework's types and our recordings. Something that stands in neither can be missing.
If you find it, tell us in an [issue](https://github.com/silverprotocol/typescript-sdk/issues).

**How to read a name:** \`a/b\` is an \`a\` that holds a \`b\`, for example an event with a message of one kind. In a path, \`[]\` means
every entry of a list, and \`*\` any name. On the right, the first name is one of our events, and the second is the place in it.

## 1. Passed on without a place of its own

What AgJSON has no member for, and where clients find it. Of an object, only the members named here
go out.

${table(["What comes in", "Where it goes"], d.carried.map((e) => [from(e), goesTo(e)]))}
${d.sets === undefined ? "" : `**The sets:**\n\n${table(["Set", "Members"], Object.entries(d.sets).map(([k, v]) => [k, named(v)]))}`}
## 2. Known, and never sent

This package has looked at each of these and leaves it out. No notice tells of it.

${table(["What comes in", "Why it stays out"], sameReason(d.notCarried).map(({ what, e }) => [what, [e.why, e.goesBack ? "**A later request may need it back;** see section 4." : "", e.note ?? ""].filter(Boolean).join(" ")]))}
## 3. Sent only if you ask for it

${table(["Option", "What", "Where it stands then", "What stands there otherwise"], requestRows(d.onRequest))}
## 4. What a later request has to give back

What is “sent” goes out whole, whatever you set. For what is “not sent”, keep the framework's own messages. “Recorded”
means that a recorded run holds it there; “source” means that it was found by reading the framework's or the
provider's code.

${renderBack(d)}
## 5. What is taken out or replaced

${table(["What", "Rule", "Where"], d.omissions.map((e) => [
    [e.what, e.keyBegins ? `Every key that begins with ${code(e.keyBegins)}${e.depth === "top" ? ", at the top only" : ", at any depth"}.` : "", e.keeps ? `These members stay: ${e.keeps.map(code).join(", ")}.` : "", e.sign ? `${at(e.sign)} says that it was there.` : ""].filter(Boolean).join(" "),
    e.item, `${e.at ? e.at.map(at).join(", ") : "everywhere"}${e.notAt ? `, but not ${e.notAt.map(at).join(", ")}` : ""}`]))}
## 6. When something fails

What clients read. With \`${d.errorTextOption}: true\` they read the framework's own text instead.

${table(["What fails", "The reason stands in", "Clients read", "In"], d.failures.map((e) => (e.none ? [e.kind, "none", "", ""] : [`${e.kind}${e.when ? `: ${e.when}` : ""}${e.readAt ? ` (read at ${e.readAt})` : ""}`, from(e), FIXED[e.byDefault], e.places.map(at).join(", ")])))}
**This package's own words:**${d.ownWords.length === 0 ? " " : ""}${d.ownWords.length === 0 ? "none." : `\n\n${table(["Words", "When"], d.ownWords.map((e) => [code(e.text), e.when]))}`}

**Sentences of the framework that go out as they are:** ${d.sentences.length === 0 ? "none." : `\n\n${table(["Sentence", "Read at", "In"], d.sentences.map((e) => [`${code(e.text)}${e.varies === "then own words" ? ", then your app's own words" : ""}`, e.readAt, e.at.map(at).join(", ")]))}`}

**Removed from a failure's text, also with the option:** ${d.removed.length === 0 ? "nothing." : `${d.removed.join("; ")}.`}

No list finds every secret, and none of these lists holds everything that the framework can send. So keep keys out of what a
model or a tool can repeat.

**Not reached by this section:**${d.notReached.length === 0 ? " " : ""}${d.notReached.length === 0 ? "none." : `\n\n${table(["Where", "Why", "What you can do"], d.notReached.map((e) => [at(e.at), e.why, e.do]))}`}
## 7. Members that say what a thing is

An unknown word in one of these leaves a notice.

${table(["Where", "Member", "An unknown word gives"], d.kinds.map((e) => [from({ ...e, member: undefined }), e.byMemberName ? `the name of the member that is there: ${e.known.map(code).join(", ")}` : `${code(e.member)}${e.orMember ? ` or ${code(e.orMember)}` : ""}`, e.unit === "event" ? "a notice for the event" : "a notice in place of the part"]))}
${d.values.length === 0 ? "" : `An unknown word in one of these is a value, and is sent as it came:\n\n${table(["Where", "Member", "Sent in"], d.values.map((e) => [from({ ...e, member: undefined }), code(e.member), at(e.goesTo)]))}`}`.replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

// ---- mapping-changes.json: what a package emits otherwise than in an earlier release, from 1.0.0 on (SPEC §12, "Mappings in major 1")

const event = (v) => typeof v === "object" && v !== null && text(v.type);
const events = list(event);
const change = record({
  change: text, first: text, options: (v) => typeof v === "object" && v !== null, framework: text,
  native: (v) => Array.isArray(v) && v.length > 0, before: list(event, 0), after: events, // nothing before: the event is new
  toldApart: (v) => v === "cannot" || record({ says: text, at: place })(v),
  earlierValueWith: maybe(text), usage: maybe(text),
});
const withheld = record({
  withheld: text, unit: maybe(oneOf("the value", "the member", "the object", "the request", "the result")), // general words only: never a name or a path
   first: (v) => typeof v === "object" && v !== null && Object.keys(v).length > 0 && Object.values(v).every(text),
  inItsPlace: maybe(text), notice: (v) => text(v) && /^(?:SP-\d{4}-\d{2}-\d{2}-\d+|GHSA(?:-[a-z0-9]{4}){3}|CVE-\d{4}-\d{4,})$/.test(v), usage: maybe(text), stored: text,
});

export function changeProblems(entries) {
  if (!Array.isArray(entries)) return ["mapping-changes.json is no list"];
  return entries.flatMap((e, i) => (change(e) || withheld(e) ? [] : [`mapping-changes[${i}] has neither the form of a change nor that of a withholding`]));
}

const NOTICE = (id) => `Security notice: ${id}.`;
/** Newest first, as the file has them. A withholding tells no input and no event. */
export const renderChanges = (entries) =>
  entries.map((e) =>
    e.withheld !== undefined
      ? `- **${Object.entries(e.first).map(([line, first]) => `${first} (${line})`).join(", ")}: ${e.withheld}**${e.unit ? ` Left out whole: ${e.unit}.` : ""}${e.inItsPlace ? ` In its place stands “${e.inItsPlace}”.` : ""} ${NOTICE(e.notice)}${e.usage ? ` ${e.usage}` : ""} Events and messages you stored before: ${e.stored}`
      : `- **${e.first}: ${e.change}**${Object.keys(e.options).length > 0 ? ` With \`${JSON.stringify(e.options)}\`.` : ""} Seen with ${e.framework}. ${e.earlierValueWith === undefined ? "" : e.earlierValueWith === "none" ? "No option brings the earlier value back. " : `\`${e.earlierValueWith}\` brings the earlier value back. `}${e.usage ? `${e.usage} ` : ""}${e.toldApart === "cannot" ? "Stored events don't tell which release wrote them." : `In stored events: ${e.toldApart.says}`}`,
  ).join("\n");

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const release = args.includes("--release"); // refuses a file with something under review
  const check = release || args.includes("--check");
  let bad = 0;
  for (const folder of args.filter((a) => !a.startsWith("--"))) {
    const file = path.join(folder, "mapping.json");
    if (!existsSync(file)) { console.error(`${file} is missing`); bad++; continue; }
    const data = JSON.parse(readFileSync(file, "utf8"));
    const wrong = problems(data);
    for (const one of wrong) console.error(`${file}: ${one}`);
    if (wrong.length > 0) { bad++; continue; }
    const page = render(data, JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8")).name);
    const target = path.join(folder, "MAPPING.md");
    // In the README: the table of what goes back, if the owner wants it there too, and the changes once there are any.
    const readme = path.join(folder, "README.md");
    const old = existsSync(readme) ? readFileSync(readme, "utf8") : "";
    const changesFile = path.join(folder, "mapping-changes.json");
    let now = old;
    const put = (mark, words, needed) => {
      const parts = now.split(new RegExp(`(<!-- ${mark}: (?:begin|end) -->)`));
      if (parts.length === 1 && !needed) return;
      if (parts.length !== 5) { console.error(`${readme}: the two marks of "${mark}" are needed once each`); bad++; return; }
      parts[2] = `\n${words.trimEnd()}\n`;
      now = parts.join("");
    };
    put("what goes back", renderBack(data), false);
    if (release && !existsSync(changesFile)) { console.error(`${changesFile} is missing. A package that changed nothing has an empty list.`); bad++; }
    if (existsSync(changesFile)) {
      const entries = JSON.parse(readFileSync(changesFile, "utf8"));
      const faults = changeProblems(entries);
      for (const one of faults) console.error(`${changesFile}: ${one}`);
      if (faults.length > 0) bad++;
      else put("mapping changes", renderChanges(entries), true);
    }
    if (now !== old && !check) writeFileSync(readme, now);
    else if (now !== old) { console.error(`${readme}: a written part is not what the JSON files say`); bad++; }
    for (const one of data.underReview ?? []) console.error(`${file}: UNDER REVIEW, not for a release: ${one}`);
    if (release && (data.underReview ?? []).length > 0) bad++;
    if (!check) writeFileSync(target, page);
    else if (!existsSync(target) || readFileSync(target, "utf8") !== page) { console.error(`${target} is not what mapping.json says`); bad++; }
    if (!check || bad === 0) console.log(`${target}: ${LISTS.map((n) => `${n} ${data[n].length}`).join(", ")}`);
  }
  process.exit(bad === 0 ? 0 : 1);
}
