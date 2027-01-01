/**
 * mapping.json says what this package does with what Pi sends, and MAPPING.md is written from it. Each entry is run here
 * with the natives of mapping-samples.json. mapping-members.md says where each member that Pi declares goes: a value is
 * planted in each, and the file compared with what comes out. `UPDATE_PI_MAPPING=1` rewrites that file.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AgEvent, reduce, REQUEST_FAILED, RESULT_UNKNOWN, TOOL_FAILED } from "@silverprotocol/core";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { createPiNormalizer, type PiNormalizerOptions } from "./index.js";
import { NOT_APPROVED } from "./same-input.js";

const FILE = new URL("./mapping-members.md", import.meta.url);
const read = (name: string): any => JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"));
type Obj = { [k: string]: any };
type Path = (string | number)[];
const MARK = "ZQxZQ";
const NUMBER = 7654321;
const OPTIONS: PiNormalizerOptions[] = [{ carryErrorText: true }, { carryCost: true }, { carrySessionSettings: true }, { carryDiagnostics: true }];

type Of<T extends AgentEvent["type"]> = Extract<AgentEvent, { type: T }>;
type Said<R> = Extract<Of<"message_end">["message"], { role: R }>;
type Part<T> = Extract<Said<"assistant">["content"][number], { type: T }>;
type ResultPart<T> = Extract<Said<"toolResult">["content"][number], { type: T }>;
type Usage = Said<"assistant">["usage"];
type Diagnostic = NonNullable<Said<"assistant">["diagnostics"]>[number];

/** Every member of Pi's declared types, at 1.12.0, in one run. `Required`: a member that Pi adds is missing here, and the types say so. */
function natives(): Obj {
  const cost: Required<Usage["cost"]> = { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 0.5, totalFromProvider: true };
  const usage: Required<Usage> = { input: 101, output: 102, cacheRead: 103, cacheWrite: 104, cacheWrite1h: 105, reasoning: 106, imageOutput: 107, totalTokens: 1108, cost };
  const error: Required<NonNullable<Diagnostic["error"]>> = { name: "n", message: "m", stack: "s", code: "c" };
  const diagnostic: Required<Diagnostic> = { type: "t", timestamp: 1, error, details: { any: "d" } };
  const thinking: Required<Part<"thinking">> = { type: "thinking", thinking: "t", thinkingSignature: "s", redacted: false };
  const words: Required<Part<"text">> = { type: "text", text: "t", textSignature: "s" };
  const toolCall: Required<Part<"toolCall">> = { type: "toolCall", id: "c1", name: "t", arguments: { any: "a" }, thoughtSignature: "s", namespace: "n", argumentsError: "e" };
  const deferred: Required<NonNullable<Said<"assistant">["deferred"]>> = { provider: "p", modelId: "m", api: "a", id: "i", expiresAt: 5, pollAfterMs: 6, data: { any: "d" } };
  const whole: Required<Said<"assistant">> = {
    role: "assistant", api: "openai-responses", provider: "p", model: "m", responseModel: "rm", responseId: "ri", providerThinkingLevel: "pl", thinkingLevel: "high",
    diagnostics: [diagnostic], usage, stopReason: "toolUse", rawStopReason: "rs", endTurn: true, timestamp: 1, durationMs: 1, content: [thinking, words, toolCall], deferred, errorMessage: "e",
  };
  const { deferred: _, errorMessage: __, ...reply } = whole; // each needs a stop reason of its own, below
  const picture: Required<ResultPart<"image">> = { type: "image", data: "AAAA", mimeType: "image/png" };
  const resultWords: Required<ResultPart<"text">> = { type: "text", text: "t", textSignature: "s" };
  const content = [resultWords, picture];
  const result = { content, details: { any: "d" }, structuredContent: { any: "s" }, usage, isError: false, terminate: true };
  const toolResult: Required<Said<"toolResult">> = { role: "toolResult", toolCallId: "c1", toolName: "t", content, details: { any: "d" }, usage, nestedCalls: { any: "n" } as never, isError: false, timestamp: 1, durationMs: 1 };
  const began: Required<Of<"tool_execution_start">> = { type: "tool_execution_start", toolCallId: "c1", toolName: "t", args: { any: "a" } };
  const goes: Required<Of<"tool_execution_update">> = { type: "tool_execution_update", toolCallId: "c1", toolName: "t", args: { any: "a" }, partialResult: { ...result, content: [{ ...resultWords }] } };
  const ended: Required<Of<"tool_execution_end">> = { type: "tool_execution_end", toolCallId: "c1", toolName: "t", result, isError: false, durationMs: 1 };
  // Through JSON, so that nothing is shared between two of them.
  return JSON.parse(JSON.stringify({
    assistant: reply,
    last: { ...reply, content: [], stopReason: "deferred", deferred },
    failed: { ...reply, content: [], stopReason: "error", errorMessage: "e" },
    toolResult: { ...toolResult, structuredContent: { any: "s" } }, // Pi's type doesn't declare that one
    system: { role: "system", content: "s", sections: [{ any: "s" }], toolsAdded: [{ any: "t" }], toolsRemoved: ["t"], timestamp: 1 },
    user: { role: "user", content: [{ type: "text", text: "u" }, { type: "image", data: "AAAA", mimeType: "image/png" }], timestamp: 1 },
    tool_execution_start: began,
    tool_execution_update: goes,
    tool_execution_end: ended,
  }));
}

function run(n: Obj, kind: string, options: PiNormalizerOptions): Obj[] {
  const end = (message: Obj) => ({ type: "message_end", message });
  const last = kind === "failed" ? n["failed"] : n["last"];
  // Pi says a result twice. The message counts only where the app brought it, so it is looked at without the tool's own events.
  const tool = kind === "toolResult" ? [] : [n["tool_execution_start"], n["tool_execution_update"], n["tool_execution_end"]];
  const pi = createPiNormalizer({ invokeId: "r", ...options });
  const events = [{ type: "agent_start" }, { type: "turn_start" }, end(n["system"]), end(n["user"]), end(n["assistant"]), ...tool, end(n["toolResult"]), { type: "turn_end", message: n["assistant"], toolResults: [n["toolResult"]] }, { type: "turn_start" }, end(last), { type: "turn_end", message: last, toolResults: [] }, { type: "agent_end", messages: [] }];
  return [...events.flatMap((e) => pi.push(e)), ...pi.flush()];
}

const leaves = (v: any, path: Path = []): [Path, unknown][] =>
  typeof v === "object" && v !== null ? Object.entries(v).flatMap(([k, x]) => leaves(x, [...path, Array.isArray(v) ? Number(k) : k])) : [[path, v]];
const named = (path: Path): string => path.map((k) => (typeof k === "number" ? "[]" : `.${k}`)).join("").slice(1);
const owner = (v: Obj, path: Path): Obj => path.slice(0, -1).reduce<any>((x, k) => x[k], v);

/** Where the value of this member comes out. */
function places(kind: string, path: Path, options: PiNormalizerOptions): string[] {
  const n = natives();
  const value = owner(n[kind], path)[path.at(-1)!];
  const planted = typeof value === "number" ? NUMBER : MARK;
  const plant = (o: Obj, p: Path) => (owner(o, p)[p.at(-1)!] = planted);
  plant(n[kind], path);
  if (kind === "assistant" && named(path) === "content[].id") for (const k of ["toolResult", "tool_execution_start", "tool_execution_update", "tool_execution_end"]) n[k]["toolCallId"] = planted;
  const out = run(n, kind, options).flatMap((e) => leaves(e).flatMap(([p, v]) => ((typeof planted === "number" ? v === planted : typeof v === "string" && v.includes(planted)) ? [`${e["type"]}: ${named(p)}`] : planted === NUMBER && v === NUMBER + 103 + 104 ? [`${e["type"]}: ${named(p)}+`] : [])));
  return [...new Set(out)];
}

const CARRIER = (where: string): string => (where.endsWith("+") ? `in the sum ${CARRIER(where.slice(0, -1))}` : `\`${where.replace(": ", "` `")}\``);

function table(): string {
  const rows: string[] = [];
  for (const [kind, native] of Object.entries(natives())) {
    for (const [path, value] of leaves(native)) {
      const name = named(path);
      if ((kind === "last" && !name.startsWith("deferred")) || (kind === "failed" && name !== "errorMessage")) continue; // as in the first reply
      if (/^(role|type|content\[\]\.type|result\.content\[\]\.type|partialResult\.content\[\]\.type)$/.test(name) || typeof value === "boolean") continue; // see the other tables
      const shown = `| ${kind === "last" || kind === "failed" ? "assistant" : kind} | \`${name.replace(/\.any$/, "")}\` |`;
      const row = (cell: string) => void (rows.includes(`${shown} ${cell} |`) || rows.push(`${shown} ${cell} |`));
      const byDefault = places(kind, path, {});
      if (byDefault.length > 0) row(byDefault.map(CARRIER).join(", "));
      const more = OPTIONS.flatMap((o) => places(kind, path, o).filter((w) => !byDefault.includes(w)).map((w) => `with \`${Object.keys(o)[0]}\`: ${CARRIER(w)}`));
      if (more.length > 0) row(more.join(", "));
      else if (byDefault.length === 0) row("**not sent**");
    }
  }
  return `| In Pi | Member | What clients get |\n| --- | --- | --- |\n${rows.join("\n")}\n`;
}

type Place = [string, string];
type Entry = Obj & { id: string };
type Sample = { natives: Obj[]; reaches: Place[] };
const MAP = read("../mapping.json");
const SAMPLES = read("./mapping-samples.json") as { [id: string]: Sample[] };
const ALL: PiNormalizerOptions = { ...Object.assign({}, ...OPTIONS), carryOriginal: true };

const plantOf = (v: unknown): string | undefined => /"\$plant":"(\w+)"/.exec(JSON.stringify(v))?.[1];
const fill = (v: any, mark: unknown): any =>
  typeof v !== "object" || v === null ? v : Array.isArray(v) ? v.map((x) => fill(x, mark)) : "$plant" in v ? (typeof mark === "string" ? `${v["$before"] ?? ""}${mark}${v["$after"] ?? ""}` : structuredClone(mark)) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, mark)]));
/** Two marks of one kind, of two lengths. */
const marks = (kind: string | undefined): [unknown, unknown] => (kind === "number" ? [7654321, 98765432] : kind === "object" ? [{ zz: MARK }, { zz: `${MARK}${MARK}` }] : [MARK, `${MARK}${MARK}`]);
const play = (natives: Obj[], options: PiNormalizerOptions): Obj[] => {
  const pi = createPiNormalizer({ invokeId: "r", ...options });
  const out = [...natives.flatMap((e) => pi.push(e)), ...pi.flush()];
  for (const e of out) AgEvent.parse(e);
  expect(reduce(out).needsResync).toBe(false);
  return out;
};
/** The path of a place as mapping.json writes it. */
const written = (path: Path): string => path.reduce<string>((at, k) => at + (typeof k === "number" ? "[]" : /^[A-Za-z_$][\w$-]*$/.test(k) ? `${at === "" ? "" : "."}${k}` : `["${k}"]`), "");
const holds = (v: unknown, mark: unknown): boolean => (typeof mark === "number" ? v === mark : typeof v === "string" && v.includes(MARK));
const found = (out: Obj[], mark: unknown): string[] => [...new Set(out.flatMap((e) => leaves(e).filter(([, v]) => holds(v, mark)).map(([p]) => `${e["type"]} ${written(typeof mark === "object" ? p.slice(0, -1) : p)}`)))].sort();
const isAt = (place: string, [event, path]: Place): boolean => place === `${event} ${path}` || place.startsWith(`${event} ${path}.`) || place.startsWith(`${event} ${path}[`);
/** With what stands at these places taken out, whatever it is. */
const without = (out: Obj[], places: Place[]): Obj[] =>
  out.map((e) => {
    const copy = structuredClone(e);
    for (const [event, path] of places) if (event === e["type"]) for (const [p] of leaves(e).filter(([p]) => isAt(`${event} ${written(p)}`, [event, path]))) {
      // The whole member goes, and every object that only held it.
      let keys = p.slice(0, p.findIndex((_, i) => written(p.slice(0, i + 1)) === path) + 1);
      do {
        const holder = owner(copy, keys);
        if (holder !== undefined) delete holder[keys.at(-1)!];
        keys = keys.slice(0, -1);
      } while (keys.length > 0 && JSON.stringify(keys.reduce<any>((x, k) => x?.[k], copy)) === "{}");
    }
    return copy;
  });
const LISTS = ["kinds", "carried", "notCarried", "onRequest", "goesBack", "failures"] as const;
const entries = (list: (typeof LISTS)[number]): [string, Entry, Sample[]][] => (MAP[list] as Entry[]).filter((e) => e["none"] !== true).map((e) => [e.id, e, SAMPLES[e.id] ?? []]);
/** Each sample with its two marks, for one set of options. */
const runs = (samples: Sample[], options: PiNormalizerOptions) => samples.flatMap(({ natives, reaches }) => marks(plantOf(natives)).map((mark) => ({ mark, reaches, out: play(fill(natives, mark), options) })));

describe("mapping.json", () => {
  it("has samples for each entry that says where something goes, and none for anything else", () => {
    expect(Object.keys(SAMPLES).filter((id) => id !== "_").sort()).toEqual(LISTS.flatMap((list) => entries(list).map(([id]) => id)).sort());
    for (const list of LISTS) for (const [id, , samples] of entries(list)) expect(samples.length, id).toBeGreaterThan(0);
  });

  it.each(entries("kinds"))("%s: an unknown word leaves one notice, and nothing of the thing", (_, entry, samples) => {
    for (const { natives } of samples) {
      const out = play(fill(natives, "new_kind"), {});
      const signs = [...out.filter((e) => e["type"] === "ext.silverprotocol.unparsed"), ...out.flatMap((e) => [e["block"], ...(e["content"] ?? [])]).filter((b) => b?.["partial"] === true).map((b) => b["raw"])];
      expect(signs).toMatchObject([{ unit: entry["unit"], reason: "unknown", name: "new_kind" }]);
    }
  });

  it("a stop reason that nobody knows is a value, and goes out as it came", () => {
    expect(MAP.values).toEqual([{ native: "message_end/assistant", member: "message.stopReason", goesTo: ["turn.done", "finishReasonRaw"] }]);
    const n = natives();
    expect(play([{ type: "agent_start" }, { type: "message_end", message: { ...n["last"], stopReason: "new_word", rawStopReason: undefined } }, { type: "agent_end", messages: [] }], {}).at(-1)).toMatchObject({ type: "turn.done", finishReasonRaw: "new_word" });
  });

  it.each(entries("carried"))("%s: goes out where the list says", (_, entry, samples) => {
    const got = new Set<string>();
    for (const { mark, reaches, out } of runs(samples, {})) {
      const at = found(out, mark);
      for (const one of at) got.add(one);
      if (plantOf(samples[0]!.natives) !== undefined) expect(at).toEqual(reaches.map((p) => p.join(" ")).sort());
      else for (const [event, path] of reaches) expect(leaves(out.filter((e) => e["type"] === event)).some(([p]) => written(p.slice(1)) === path), `${event} ${path}`).toBe(true); // yes or no, or a count
    }
    for (const place of entry["members"]?.map((m: string) => [entry["in"][0], `${entry["in"][1]}.${m}`] as Place) ?? [entry["in"], ...(entry["alsoIn"] ?? [])]) {
      if (got.size > 0 && place[1] !== "metadata.endTurn") expect([...got].some((one) => isAt(one, place)), place.join(" ")).toBe(true); // endTurn: yes or no
    }
  });

  it.each(entries("notCarried"))("%s: goes out nowhere, whatever is asked for, and no notice tells of it", (_, __, samples) => {
    for (const options of [{}, ALL]) for (const { mark, out } of runs(samples, options)) {
      expect(found(out, mark)).toEqual([]);
      expect(out.filter((e) => /unparsed/.test(e["type"]))).toEqual([]);
    }
  });

  it.each(entries("onRequest"))("%s: only on request, at the places of the list, and nothing else changes", (_, entry, samples) => {
    const places = (entry["places"] as { at: Place; instead?: { fixed?: string } }[]).map((p) => p.at);
    const got = new Set<string>();
    const isPlanted = plantOf(samples[0]!.natives) !== undefined;
    for (const { natives } of samples) {
      const [one, two] = marks(plantOf(natives)).map((mark) => [mark, play(fill(natives, mark), {}), play(fill(natives, mark), { [entry["option"]]: true })] as const);
      expect(one![1]).toEqual(two![1]); // nothing depends on what was left out
      for (const [mark, bare, full] of [one!, two!]) {
        if (isPlanted) expect(found(bare, mark)).toEqual([]);
        for (const at of found(full, mark)) got.add(at);
        if (/^carry(Original|ErrorText)$/.test(entry["option"])) expect(without(full, places).map((e) => ({ ...e, partial: undefined, block: undefined, content: undefined }))).toEqual(without(bare, places).map((e) => ({ ...e, partial: undefined, block: undefined, content: undefined })));
        for (const { at, instead } of entry["places"]) if (instead?.fixed !== undefined && found(full, mark).some((g) => isAt(g, at))) expect(leaves(bare.filter((e) => e["type"] === at[0])).filter(([p]) => written(p.slice(1)) === at[1]).map(([, v]) => v)).toContain(instead.fixed);
      }
    }
    if (!isPlanted) { // yes or no
      const at = ({ natives }: Sample, options: PiNormalizerOptions) => leaves(play(natives, options).filter((e) => e["type"] === places[0]![0])).filter(([p]) => written(p.slice(1)) === places[0]![1]).map(([, v]) => v);
      expect([entry["holds"], ...samples.map((one) => [at(one, {}), at(one, { [entry["option"]]: true })])]).toEqual(["boolean", [[], [true]], [[], [false]]]);
      return;
    }
    for (const place of places) expect([...got].some((g) => isAt(g, place)), place.join(" ")).toBe(true);
    for (const g of got) expect(places.some((place) => isAt(g, place)), g).toBe(true);
  });

  it.each(entries("goesBack"))("%s: goes out whole, with no option and with all of them", (_, entry, samples) => {
    for (const options of [{}, ALL]) for (const { mark, out } of runs(samples, options)) {
      const [[event, path]] = entry["places"] as [Place];
      expect(leaves(out.filter((e) => e["type"] === event)).filter(([p]) => written(p.slice(1)) === path).map(([, v]) => v)).toContain(mark);
      expect(found(out, mark)).toEqual([`${event} ${path}`]);
    }
  });

  it.each(entries("failures"))("%s: clients read what the list says", (_, entry, samples) => {
    const own = /^(?:app|tool)'s words$/.test(entry["byDefault"]);
    for (const { natives } of samples) {
      const [one, two] = marks("text").map((mark) => play(fill(natives, mark), {}));
      if (own) expect(found(one!, MARK)).toEqual(entry["places"].map((p: Place) => p.join(" ")));
      else {
        expect(one).toEqual(two);
        expect(found(one!, MARK)).toEqual([]);
        const fixed = entry["byDefault"] === "tool" ? TOOL_FAILED : REQUEST_FAILED;
        const carried = play(fill(natives, MARK), { carryErrorText: true });
        expect(found(carried, MARK)).toEqual(entry["places"].map((p: Place) => p.join(" ")));
        expect(JSON.parse(JSON.stringify(carried).replaceAll(MARK, fixed))).toEqual(one);
        expect(entry["places"].every(([event]: Place) => (event === "tool.done") === (fixed === TOOL_FAILED))).toBe(true);
      }
    }
  });

  it("names each of Pi's sentences that go out, and each text that is this package's own", () => {
    const [{ natives }] = SAMPLES["fail-tool"] as [Sample];
    const said = (text: string) => play(fill(natives, text), {}).find((e) => e["type"] === "tool.done")!["content"][0].text;
    for (const { text } of MAP.sentences) expect([said(text), said(`${text}.`)]).toEqual([text, TOOL_FAILED]);
    const reply = natives.find((e) => e["message"]?.role === "assistant")!["message"];
    const start = { type: "agent_start" };
    const deep = JSON.parse(`${"[".repeat(1100)}${"]".repeat(1100)}`);
    const ofClient = [start, { type: "message_end", message: { ...reply, content: [{ type: "toolCall", id: "c1", name: "t", arguments: { deep } }], stopReason: "toolUse" } }, { type: "__host_client_call__", toolCallId: "c1" }];
    const own = [
      play([start, { type: "message_end", message: { ...reply, content: [{ type: "toolCall", id: "c1", name: "t", arguments: { deep } }], stopReason: "toolUse" } }, { type: "__host_ask__", ask: { askId: "q", kind: "approval", toolCallId: "c1" } }], {}).find((e) => e["type"] === "hitl.ask")!["message"],
      play(ofClient, {}).find((e) => e["type"] === "hitl.ask")!["message"],
      NOT_APPROVED,
      play([start, { type: "message_end", message: { ...reply, content: [], stopReason: "error" } }, { type: "agent_end", messages: [] }], {}).at(-1)!["message"],
      play([{ type: "__host_started__", toolCallId: "c1" }, start, { type: "message_end", message: { role: "toolResult", toolCallId: "c1", toolName: "t", content: [{ type: "text", text: RESULT_UNKNOWN }], isError: true, timestamp: 1 } }], {}).find((e) => e["type"] === "tool.done")!["content"][0].text,
      play([start, { type: "__host_started__" }], {}).find((e) => e["type"] === "error")!["message"].replace("__host_started__", "<name>"),
    ];
    expect(MAP.ownWords.map(({ text }: Obj) => text)).toEqual(own);
  });

  it("lists each member that Pi declares and nobody gets", () => {
    // These repeat the call; and what protocol hasn't decided stands in `underReview`.
    const elsewhere = /^(?:toolResult|tool_execution_end) (?:result\.)?(?:details|nestedCalls)|^tool_execution_update partialResult\.details|^assistant diagnostics\[\]\.details$|^tool_execution_\w+ tool(?:CallId|Name)$/;
    const names = readFileSync(FILE, "utf8").split("\n").flatMap((row) => /^\| (\w+) \| `([^`]+)` \| \*\*not sent/.exec(row)?.slice(1).join(" ") ?? []).filter((one) => !elsewhere.test(one));
    const listed = (MAP.notCarried as Entry[]).flatMap((e) => [{}, ...(e["alsoSpelled"] ?? [])].map((also) => ({ ...e, ...also }))).map((e) => `${e["native"].replace(/^message_\w+\//, "")} ${(e["member"] ?? "").replace(/^message\.?/, "")}`.trim());
    // toolsAdded and toolsRemoved: how many there are is on list 1.
    expect(names.filter((one) => !/^system tools/.test(one) && !listed.some((l) => one === l || one.startsWith(`${l}.`) || one.startsWith(`${l}[`) || one.startsWith(`${l} `)))).toEqual([]);
  });
});

const FILE_TEXT = readFileSync(FILE, "utf8");
const [BEGIN, END] = ["<!-- members:begin -->\n", "<!-- members:end -->"];
const booleans = (n: Obj) => Object.entries(n).flatMap(([kind, v]) => leaves(v).filter(([, x]) => typeof x === "boolean").map(([p]) => `${kind === "last" || kind === "failed" ? "assistant" : kind} ${named(p)}`));

describe("mapping-members.md", () => {
  it("says where each member comes out", () => {
    const [i, j] = [FILE_TEXT.indexOf(BEGIN), FILE_TEXT.indexOf(END)];
    expect(Math.min(i, j)).toBeGreaterThan(0);
    const text = FILE_TEXT.slice(0, i + BEGIN.length) + table() + FILE_TEXT.slice(j);
    if (process.env["UPDATE_PI_MAPPING"] === "1") writeFileSync(FILE, text);
    else expect(FILE_TEXT).toBe(text);
  });

  it("names every member that is true or false", () => {
    for (const b of new Set(booleans(natives()))) expect(FILE_TEXT, b).toContain(`| ${b.replace(" ", " | `")}\` |`);
  });
});
