// Contract cases that read a package's own lists (mapping.json): what it carries, what it doesn't, and by which member it
// tells kinds apart (§10 item 84), what goes out on request alone (item 97), the framework's words about a failure (item
// 128), and the package's own words and fixed strings (item 129). An entry that no recording holds needs a small run in the
// package's src/mapping-samples.json, with `{"$plant": …}` where its value stands. For one package alone: `-t "lists of pi"`.
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { type AgEvent, reduce } from "@silverprotocol/core";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { createPiNormalizer } from "@silverprotocol/pi";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { at, holders, type Kind, type Normalizer, NOTHING, parsePath, type Place, planted, type Raw, readPublished, recordings, type Sample, spelledOut, unitsOf, valuesAt, without } from "./published-lists.js";

const REQUEST = "The request failed. Details are not shown.";
const TOOL = "The tool call failed. Details are not shown.";
const makers: Record<string, [make: (options: never) => Normalizer, recorded: string]> = {
  "claude-agent-sdk": [createClaudeNormalizer, "claude"], "openai-agents": [createOpenaiNormalizer, "openai"], "google-adk": [createAdkNormalizer, "adk"], "vercel-ai": [createVercelNormalizer, "vercel"], pi: [createPiNormalizer, "pi"],
};
/** All that a reader could find of a value: the events, each block's pieces joined, and the stored conversation. */
const all = (events: readonly Raw[]): string => {
  const pieces = new Map<unknown, string>();
  for (const one of events) if (typeof one["delta"] === "string") pieces.set(one["id"] ?? one["toolCallId"], (pieces.get(one["id"] ?? one["toolCallId"]) ?? "") + one["delta"]);
  return [JSON.stringify(events), ...pieces.values(), JSON.stringify(reduce(events as unknown as AgEvent[]).result)].join("\n");
};
const MARKS = { text: ["PLANTED-a", "PLANTED-b-and-much-longer"], number: [90417.25, 7_730_519], object: [{ zz: "PLANTED-a" }, { zz: "PLANTED-b and much longer" }] } as const;
/** A planted value's own word: whatever is made of the value, it is still in it. */
const wordOf = (mark: unknown): string => (typeof mark === "number" ? String(mark) : "PLANTED");
const holdsIt = (value: unknown, mark: unknown): boolean => value !== undefined && JSON.stringify(value).includes(wordOf(mark));

describe.each(Object.keys(makers))("the lists of %s", (name) => {
  const folder = new URL(`../../${name}/`, import.meta.url);
  const published = readPublished(folder);
  const { lists, samples } = typeof published === "string" ? { lists: undefined, samples: {} as Record<string, Sample[]> } : published;
  const { kinds = [], carried = [], notCarried = [], goesBack = [], onRequest = [], failures = [], sentences = [], ownWords = [], sets = {}, errorTextOption = "" } = lists ?? {};
  const [make, recorded] = makers[name]!;
  const everything = Object.fromEntries(onRequest.map(({ option }) => [option, true]));
  /** A run to its end, and what the push of one of its natives gave. */
  const play = (natives: readonly unknown[], options: Raw = {}, index = -1): { events: Raw[]; own: Raw[] } => {
    const normalizer = make({ invokeId: "i", ...options } as never);
    const given = natives.map((one) => normalizer.push(one as never));
    return JSON.parse(JSON.stringify({ events: [...given.flat(), ...normalizer.flush()], own: given[index] ?? [] })) as { events: Raw[]; own: Raw[] };
  };
  const run = (sample: Sample, options: Raw, value: unknown): Raw[] => {
    const { events } = play(planted(sample.natives, value), { ...sample.options, ...options });
    return events;
  };
  const key = (place: Place): string => place.join(" ");

  it("are there, and every entry has a run that reaches each of its places", () => {
    expect(typeof published === "string" ? published : "").toBe("");
    const missing = [...goesBack, ...onRequest.map(({ id, places }) => ({ id, places: places.map((one) => one.at) })), ...failures.flatMap(({ id, places }) => (places === undefined ? [] : [{ id, places }]))].flatMap(({ id, places }) => {
      const reached = new Set((samples[id] ?? []).flatMap(({ reaches = [] }) => reaches.map(key)));
      return places.map(key).filter((one) => !reached.has(one)).map((one) => `${id}: ${one}`);
    });
    expect(missing).toEqual([]);
    const known = new Set([...kinds, ...carried, ...notCarried, ...goesBack, ...onRequest, ...failures].map(({ id }) => id));
    expect(Object.keys(samples).filter((id) => id !== "_" && !known.has(id))).toEqual([]);
  });

  const runs = recordings(recorded);
  const isSign = (event: Raw): boolean => /^ext\.[^.]+\.unparsed$/.test(String(event["type"]));
  const signs = (events: readonly Raw[]): number => events.filter(isSign).length + (JSON.stringify(events).match(/"partial":true/g) ?? []).length;
  const hasPlant = (sample: Sample): boolean => JSON.stringify(sample.natives).includes('"$plant"');
  /** The first recordings in which an entry's native stands with the member that it names. */
  const found = (entry: { native: string; within?: string; member?: string; position?: string }): { natives: unknown[]; index: number; path: string[] }[] =>
    runs.flatMap(({ natives }) => unitsOf(natives, entry, kinds).filter(({ value }) => [entry.member, entry.position].every((path) => path === undefined || valuesAt(value, path).some((one) => leaves(one).length > 0))).slice(0, 1).map(({ index, path }) => ({ natives, index, path }))).slice(0, 4);

  /** Every place that a list names in one kind of event, for what is carried: with it, the members that go out there. */
  const listed = (event: string): string[][] =>
    [
      ...carried.flatMap((entry) => [entry.in, ...(entry.alsoIn ?? [])].flatMap(([type, path]) => (type !== event ? [] : entry.members === undefined || path !== entry.in[1] ? [path] : spelledOut(entry.members, sets, path)))),
      ...[...goesBack.flatMap(({ places }) => places), ...onRequest.flatMap((one) => [...one.places.map((each) => each.at), ...(one.leavesWithIt ?? [])]), ...failures.flatMap(({ places = [] }) => places)].flatMap(([type, path]) => (type === event ? [path] : [])),
    ].map(parsePath);
  const isListed = (path: readonly string[], event: string): boolean => listed(event).some((names) => names.length <= path.length && names.every((name, step) => name === "*" || (name === "[]" ? /^\d+$/.test(path[step]!) : name === path[step])));

  for (const entry of carried) {
    it(`carried, ${entry.id}: it stands at its places and in no other event, and beside it nothing that no list names`, () => {
      const own = (samples[entry.id] ?? []).filter(hasPlant);
      expect((samples[entry.id] ?? []).length + found(entry).length, "no recording and no sample holds it").toBeGreaterThan(0);
      const events = new Set([entry.in, ...(entry.alsoIn ?? [])].map(([event]) => event));
      for (const sample of own) {
        // The sample says with `{"$plant": "number"}` what kind of value stands there.
        const [mark] = MARKS[(/"\$plant":"(text|number|object)"/.exec(JSON.stringify(sample.natives))?.[1] ?? "text") as keyof typeof MARKS];
        const given = run(sample, {}, mark);
        expect(given.filter((event) => !events.has(String(event["type"])) && holdsIt(event, mark)).map(({ type }) => type)).toEqual([]);
        for (const place of sample.reaches.length > 0 ? sample.reaches : [entry.in]) expect(at(given, place).some((value) => holdsIt(value, mark)), key(place)).toBe(true);
      }
      // Of what can't be planted, a true or false, the sample shows that it is there.
      for (const sample of (samples[entry.id] ?? []).filter((one) => !hasPlant(one))) for (const place of sample.reaches) expect(at(run(sample, {}, undefined), place).length, key(place)).toBeGreaterThan(0);
      if (entry.members === undefined) return;
      const streams = [...own.map((sample) => run(sample, {}, MARKS.text[0])), ...found(entry).map(({ natives }) => play(natives).events)];
      const unlisted = streams.flatMap((stream) => stream.filter(({ type, kind }) => type === entry.in[0] && (entry.frameKind === undefined || kind === entry.frameKind)).flatMap((event) => paths(event)).filter(({ path }) => within(path, parsePath(entry.in[1])) && !isListed(path, entry.in[0])).map(({ path }) => path.join(".")));
      expect([...new Set(unlisted)]).toEqual([]);
    });
  }
  for (const entry of notCarried) {
    it(`not carried, ${entry.id}: nothing of it goes out, and no notice says so`, () => {
      const own = samples[entry.id] ?? [];
      const recordedOnes = found(entry);
      expect(own.length + recordedOnes.length, "no recording and no sample holds it").toBeGreaterThan(0);
      for (const sample of own.filter(hasPlant)) {
        const [first, second, none] = [...MARKS.text, NOTHING].map((mark) => run(sample, {}, mark)) as [Raw[], Raw[], Raw[]];
        expect(second).toEqual(first);
        expect(all(first)).not.toContain("PLANTED");
        expect(signs(first)).toBe(signs(none));
      }
      if (own.some(hasPlant)) return;
      for (const { natives, index, path } of recordedOnes) {
        const place = entry.member ?? entry.position;
        if (place === undefined) {
          expect(play(natives, {}, index).own.filter((event) => String(event["type"]).startsWith("ext.") || JSON.stringify(event).includes('"provider-raw"'))).toEqual([]);
          continue;
        }
        const others = structuredClone(natives);
        const unit = path.reduce<unknown>((inner, step) => (inner as Raw)[step], others[index]) as Raw;
        for (const [holder, last] of holders(unit, parsePath(place))) holder[last] = another(holder[last]);
        expect(play(others).events).toEqual(play(natives).events);
      }
      if (recordedOnes.length === 0) for (const sample of own) expect(signs(run(sample, {}, undefined))).toBe(0);
    });
  }
  for (const entry of kinds) {
    it(`a kind, ${entry.id}: a word that nobody knows leaves a notice, and nothing of what stood beside it`, () => {
      const own = (samples[entry.id] ?? []).filter(hasPlant);
      const seen = new Map<string, { natives: unknown[]; index: number; path: string[] }>();
      if (entry.unit === "event") for (const { natives } of runs) for (const one of worded(natives, entry)) if (!seen.has(one.word)) seen.set(one.word, { natives, ...one });
      expect(own.length + seen.size, "no recording and no sample holds it").toBeGreaterThan(0);
      for (const sample of own) {
        // The sample holds a made-up word, with the mark in its place or beside it. A notice names the word at most.
        const events = run(sample, {}, MARKS.text[0]);
        expect(signs(events)).toBeGreaterThan(0);
        expect(JSON.stringify(events, (name, value: unknown) => (name === "name" ? undefined : value))).not.toContain("PLANTED");
      }
      const wrong = [...seen].flatMap(([word, { natives, index, path }]) => {
        const changed = structuredClone(natives);
        const holder = path.reduce<unknown>((inner, step) => (inner as Raw)[step], changed[index]) as Raw;
        if (entry.byMemberName) {
          delete holder[word];
          holder["zzNew"] = { zzFresh: "PLANTED-4711" };
        } else for (const [inner, last] of holders(holder, parsePath(entry.member!))) [inner[last], inner["zzFresh"]] = ["zz_new.kind-1", "PLANTED-4711"];
        const [before, after] = [play(natives, {}, index), play(changed, {}, index)];
        return [...(signs(after.events) > signs(before.events) || (signs(before.own) > 0 && signs(after.own) > 0) ? [] : [`${word}: no notice`]), ...(JSON.stringify(after.events).includes("4711") ? [`${word}: what stood beside it goes out`] : [])];
      });
      expect(wrong).toEqual([]);
    });
  }

  for (const entry of goesBack) {
    for (const [index, sample] of (samples[entry.id] ?? []).entries()) {
      it(`what goes back, ${entry.id} ${index}: whole at its place, whatever was asked for`, () => {
        for (const options of [{}, everything]) for (const mark of MARKS.text) {
          const events = run(sample, options, mark);
          for (const place of sample.reaches) expect(at(events, place).some((value) => holdsIt(value, mark)), key(place)).toBe(true);
        }
      });
    }
  }
  for (const entry of onRequest) {
    for (const [index, sample] of (samples[entry.id] ?? []).entries()) {
      it(`on request, ${entry.id} ${index}: nothing of it without the options, and with them it stands at the named places alone`, () => {
        if (entry.holds === "boolean") {
          // Nothing can be planted in it: the entry's samples are two runs, one with each value.
          const both = (options: Raw): Raw[][] => (samples[entry.id] ?? []).slice(0, 2).map((one) => run(one, options, undefined));
          const [bare, full] = [both({}), both(everything)];
          expect(bare[1]).toEqual(bare[0]);
          expect(new Set(full.flatMap((events) => entry.places.flatMap((one) => at(events, one.at))))).toEqual(new Set([true, false]));
          return;
        }
        const marks = MARKS[entry.holds];
        const bare = marks.map((mark) => run(sample, {}, mark));
        expect(bare[1]).toEqual(bare[0]);
        for (const [i, mark] of marks.entries()) expect(all(bare[i]!)).not.toContain(wordOf(mark));
        if (entry.holds === "number") expect(run(sample, {}, NOTHING)).toEqual(bare[0]);
        expect(bare[0]!.filter(({ type }) => type === "ext.agjson.left-out")).toEqual([]);
        for (const { at: place, instead } of entry.places) if (instead?.fixed !== undefined && sample.reaches.some((one) => key(one) === key(place))) expect(at(bare[0]!, place).some((value) => says(value, instead.fixed!)), key(place)).toBe(true);

        const places = onRequest.flatMap((one) => [...one.places.map((each) => each.at), ...(one.leavesWithIt ?? [])]);
        const types = onRequest.flatMap((one) => one.onlyThen ?? []);
        for (const mark of marks) {
          const full = run(sample, everything, mark);
          for (const place of sample.reaches) {
            // A fixed value can stand at a place of its own, which is empty as soon as the real one comes.
            const isEmptyThen = entry.places.some((one) => key(one.at) === key(place) && one.instead?.fixed !== undefined) && at(full, place).length === 0;
            expect(isEmptyThen || at(full, place).some((value) => holdsIt(value, mark)), key(place)).toBe(true);
          }
          expect(without(full, places, types)).toEqual(without(bare[0]!, places, types));
          // With the entry struck from the list the same comparison finds the difference.
          const others = onRequest.filter((one) => one.option !== entry.option).flatMap((one) => [...one.places.map((each) => each.at), ...(one.leavesWithIt ?? [])]);
          const struck = without(full, others);
          if (sample.reaches.some((place) => at(struck, place).some((value) => holdsIt(value, mark)))) expect(struck).not.toEqual(without(bare[0]!, others));
        }
      });
    }
  }

  for (const entry of failures) {
    for (const [index, sample] of (samples[entry.id] ?? []).entries()) {
      it(`a failure, ${entry.id} ${index}: ${entry.byDefault} by default`, () => {
        const [first, second] = MARKS.text.map((mark) => run(sample, {}, mark)) as [Raw[], Raw[]];
        if (entry.byDefault === "request" || entry.byDefault === "tool") {
          const fixed = entry.byDefault === "request" ? REQUEST : TOOL;
          expect(second).toEqual(first);
          expect(all(first)).not.toContain("PLANTED");
          for (const mark of MARKS.text) {
            const carried = run(sample, { [errorTextOption]: true }, mark);
            for (const place of sample.reaches) {
              expect(at(first, place).some((value) => says(value, fixed)), key(place)).toBe(true);
              expect(at(carried, place).some((value) => holdsIt(value, mark)), key(place)).toBe(true);
            }
            const copies = failures.flatMap(({ places = [] }) => places);
            expect(without(carried, copies)).toEqual(without(first, copies));
          }
        } else {
          // The option changes nothing here: these are not the framework's words.
          expect(run(sample, { [errorTextOption]: true }, MARKS.text[0])).toEqual(first);
        }
        // What a client reads at these places is a fixed string or on a list.
        const worded = [...ownWords, ...sentences].map(({ text }) => text);
        // One word is a code and no text.
        const isKnown = (value: unknown): boolean => says(value, REQUEST) || says(value, TOOL) || (typeof value === "string" && !value.trim().includes(" ")) || (typeof value === "string" && worded.some((one) => fits(value, one)));
        if (entry.byDefault !== "app's words" && entry.byDefault !== "tool's words") expect(sample.reaches.flatMap((place) => at(first, place)).filter((value) => !isKnown(value))).toEqual([]);
      });
    }
  }
  for (const sentence of sentences) {
    it(`the framework's own sentence "${sentence.text}" goes out as it is, and with one character more it doesn't`, () => {
      const said = sentence.text.replace("<number>", "7");
      const runs = failures.filter(({ byDefault }) => byDefault !== "app's words" && byDefault !== "tool's words").flatMap(({ id }) => samples[id] ?? []).filter(({ reaches }) => reaches.some((one) => sentence.at.map(key).includes(key(one))));
      const reached = runs.filter((sample) => sentence.at.some((place) => at(run(sample, {}, said), place).includes(said)));
      expect(reached.length).toBeGreaterThan(0);
      if (sentence.varies !== "then own words") for (const sample of reached) expect(all(run(sample, {}, `${said}!`))).not.toContain(`${said}!`);
    });
  }
  it("the package's own words are in its source, word for word", () => {
    const source = [new URL("src/", folder), new URL("../core/src/", folder)].flatMap((from) => readdirSync(from).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts")).map((file) => readFileSync(new URL(file, from), "utf8"))).join("\n");
    const isThere = (text: string): boolean => text.split(/<[^>]+>/).map((part) => part.trim()).filter((part) => part !== "").every((part) => source.includes(part));
    expect(ownWords.map(({ text }) => text).filter((text) => !isThere(text))).toEqual([]);
  });
});

/** Whether a text is a listed one; `<status>` stands for anything, and what follows a part in brackets can be missing. */
function fits(value: string, listed: string): boolean {
  const parts = listed.split(/<[^>]+>/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${parts.join(".+")}$`, "s").test(value);
}

/** Whether a value is a text, or holds it, also as the text of an object that a tool gave. */
function says(value: unknown, text: string): boolean {
  return typeof value === "string" ? value.includes(text) : JSON.stringify(value ?? null).includes(text);
}
/** Another value of the same type. */
function another(value: unknown): unknown {
  if (typeof value === "string") return `${value}-other`;
  if (typeof value === "number") return value + 1;
  if (typeof value === "boolean") return !value;
  if (Array.isArray(value)) return [];
  return typeof value === "object" && value !== null ? { zzOther: 1 } : value;
}
/** Every value in an object that is no object itself, with the way to it. */
function paths(value: unknown, path: string[] = []): { path: string[] }[] {
  if (typeof value !== "object" || value === null) return value === undefined || value === null ? [] : [{ path }];
  return Object.entries(value).flatMap(([name, one]) => paths(one, [...path, name]));
}
const within = (path: readonly string[], names: readonly string[]): boolean => names.every((name, step) => path[step] !== undefined && (name === "*" || (name === "[]" ? /^\d+$/.test(path[step]!) : name === path[step])));
/** What is left in a value: everything that is no empty list or object. */
function leaves(value: unknown): unknown[] {
  return typeof value !== "object" || value === null ? (value === undefined || value === null ? [] : [value]) : Object.values(value).flatMap(leaves);
}
/** The units of a run whose kind is told by an entry of `kinds`, each with its word. */
function worded(natives: readonly unknown[], kind: Kind): { word: string; index: number; path: string[] }[] {
  const wordsOf = (value: Raw): string[] => (kind.byMemberName ? (kind.known ?? []).filter((name) => Object.hasOwn(value, name)) : valuesAt(value, kind.member!).filter((word): word is string => typeof word === "string" && (kind.unit === "event" || kind.known === undefined || kind.known.includes(word))));
  const find = (value: unknown, index: number, path: string[]): { word: string; index: number; path: string[] }[] => {
    if (typeof value !== "object" || value === null) return [];
    const isOne = !Array.isArray(value) && (kind.native.startsWith("<") || Object.values(value).includes(kind.native));
    const own = isOne ? wordsOf(value as Raw).map((word) => ({ word, index, path })) : [];
    return kind.unit === "event" ? own : [...own, ...Object.entries(value).flatMap(([name, one]) => find(one, index, [...path, name]))];
  };
  return natives.flatMap((native, index) => find(native, index, []));
}
