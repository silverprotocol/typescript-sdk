/**
 * mapping.json, the lists of what this package carries, leaves out, sends on request and gives back. Each entry has runs in
 * mapping-samples.json with a planted value, and the value has to come out where the entry says, and nowhere else.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AgEvent, KnownMembers } from "@silverprotocol/core";
import { createVercelNormalizer } from "./index.js";
import { GOES_BACK, PROVIDERS } from "./members.js";

type Place = [string, string];
type Entry = { id: string; native: string; member?: string; in: Place; places: { at: Place; instead?: { fixed?: string } }[]; option: string; note?: string; none?: true; byDefault: string; anyName?: true };
type Sample = { natives: object[]; reaches?: Place[] };
const file = (name: string): string => readFileSync(new URL(name, import.meta.url), "utf8");
const lists = JSON.parse(file("../mapping.json")) as { [list: string]: Entry[] } & { sets: { [name: string]: (string | object)[] } };
const samples = JSON.parse(file("./mapping-samples.json")) as { [id: string]: Sample[] };
const SCRIPT = "../../../scripts/render-mapping.mjs";
const script = (await import(new URL(SCRIPT, import.meta.url).href)) as { parsePath(path: string): string[]; problems(data: object): string[]; render(data: object, name: string): string; renderBack(data: object): string };

const W = "PLANTED-VALUE", N = 987654321;
const plant = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(plant);
  if (typeof v !== "object" || v === null) return v;
  const kind = (v as { $plant?: string }).$plant;
  return kind === "text" ? W : kind === "number" ? N : kind === "object" ? { a: W } : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plant(x)]));
};
const paths = (v: unknown, at: string[] = []): string[][] =>
  Array.isArray(v) ? v.flatMap((x) => paths(x, [...at, "[]"]))
  : typeof v === "object" && v !== null ? Object.entries(v).flatMap(([k, x]) => paths(x, [...at, k]))
  : v === N || (typeof v === "string" && (v.includes(W) || v.includes(String(N)))) ? [at] : [];
const events = (natives: object[], options: object = {}): AgEvent[] => {
  const n = createVercelNormalizer({ invokeId: "i", ...options });
  return [...natives.flatMap((x) => n.push(plant(x))), ...n.flush()];
};
const found = (natives: object[], options?: object) => events(natives, options).flatMap((e) => paths(e).map((path) => ({ type: e.type as string, path })));
const meets = ({ type, path }: { type: string; path: string[] }, [event, at]: Place): boolean => {
  const want = script.parsePath(at);
  return type === event && want.length <= path.length && want.every((w, i) => w === "*" || w === path[i]);
};
/** What a value reaches, over all runs of the entry: every place of `wanted`, and with `only` no other. */
const reaches = (id: string, wanted: Place[], options: object = {}, only = true, change = (natives: object[]) => natives): void => {
  const got = samples[id]!.flatMap(({ natives }) => found(change(natives), options));
  if (only) expect(got.filter((g) => !wanted.some((w) => meets(g, w)))).toEqual([]);
  expect(wanted.filter((w) => !got.some((g) => meets(g, w)))).toEqual([]);
};
const nowhere = (id: string, options?: object): void => expect(samples[id]!.flatMap(({ natives }) => found(natives, options))).toEqual([]);
const notices = (id: string): number => samples[id]!.flatMap(({ natives }) => events(natives)).filter((e) => e.type === "ext.vercel.unparsed").length;
const ALL = { carryErrorText: true, carryToolList: true, carrySummary: true, carryCost: true };
const each = (list: string): [string, Entry][] => lists[list]!.filter((e) => !e.none).map((e) => [e.id, e]);

describe("the lists in mapping.json", () => {
  it("have the form that all packages share, and MAPPING.md and the README are written from them", () => {
    expect(script.problems(lists)).toEqual([]);
    expect(file("../MAPPING.md")).toBe(script.render(lists, "@silverprotocol/vercel-ai"));
    expect(file("../README.md").split(/<!-- what goes back: (?:begin|end) -->/)[1]!.trim()).toBe(script.renderBack(lists).trim());
  });

  it("name each entry once, and each has a run", () => {
    const ids = ["kinds", "carried", "notCarried", "onRequest", "goesBack", "failures"].flatMap((list) => each(list).map(([id]) => id));
    expect(Object.keys(samples).sort()).toEqual([...ids].sort());
    expect(ids.length).toBeGreaterThan(115);
  });

  it("name the members that the package knows of each provider, and no other", () => {
    const flat = (known: KnownMembers, at = ""): string[] =>
      known === true || known === "plain" ? [at] : Array.isArray(known) ? flat(known[0]!, `${at}[]`) : Object.entries(known).flatMap(([k, v]) => flat(v as KnownMembers, at === "" ? k : `${at}.${k}`));
    expect(lists.sets["goes back"]).toEqual(Object.keys(GOES_BACK));
    for (const name of ["openai", "anthropic", "google", "cohere", "perplexity", "openrouter"]) {
      const own = Object.fromEntries(Object.entries(PROVIDERS[name] as { [k: string]: KnownMembers }).filter(([k]) => !Object.hasOwn(GOES_BACK, k)));
      expect(lists.sets[`${name} metadata`], name).toEqual(flat(own));
    }
  });

  it.each(each("kinds"))("%s: an unknown word leaves one notice and nothing else", (id) => {
    nowhere(id);
    expect(notices(id)).toBe(1);
  });
  it.each(each("carried"))("%s goes out at its place alone", (id, entry) => {
    reaches(id, [entry.in]);
    expect(notices(id)).toBe(0);
  });
  it.each(each("notCarried"))("%s stays here, and no notice tells of it", (id, entry) => {
    nowhere(id);
    nowhere(id, entry.note === undefined ? { ...ALL, carryOriginal: true } : ALL);
    expect(notices(id)).toBe(0);
  });
  it.each(each("onRequest"))("%s goes out only on request", (id, entry) => {
    nowhere(id);
    reaches(id, entry.places.map((p) => p.at), { [entry.option]: true });
    for (const { at, instead } of entry.places)
      if (instead?.fixed !== undefined) expect(samples[id]!.flatMap(({ natives }) => events(natives)).filter((e) => e.type === at[0]).map((e) => JSON.stringify(e)).join()).toContain(instead.fixed);
  });
  it.each(each("goesBack"))("%s goes out whole, whatever is set and whoever the provider is", (id, entry) => {
    const places = entry.places as unknown as Place[];
    reaches(id, places);
    reaches(id, places, { ...ALL, carryOriginal: true }, false);
    // Parts of the type `custom` have kinds that belong to a provider.
    const others = places.filter(([event]) => event !== "content.block" && event !== "ext.vercel.frame");
    const renamed = (natives: object[]) => (natives.some((p) => (p as { type?: string }).type === "custom") ? [] : (JSON.parse(JSON.stringify(natives).replace(/"providerMetadata":\{"\w+"/g, '"providerMetadata":{"made-up"')) as object[]));
    reaches(id, others, {}, false, renamed);
  });
  it.each(each("failures"))("%s has the text that the list says", (id, entry) => {
    const places = entry.places as unknown as Place[];
    if (/^(app|tool)'s words$/.test(entry.byDefault)) return reaches(id, places);
    nowhere(id);
    reaches(id, places, { carryErrorText: true });
  });
});
