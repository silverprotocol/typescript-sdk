/**
 * The list of declared members in carried-records.ts against the types of the installed
 * @google/adk and @google/genai. A member that Google or ADK adds, and that the list
 * lacks, would be read as unknown and not be sent; one they drop stands there
 * for nothing. Either is a difference, and so is a record that turns up inside another.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { KnownMembers } from "@silverprotocol/core";
import { RECORDS } from "./carried-records.js";

/** The folder a package is installed in. */
function rootOf(require: NodeJS.Require, name: string): string {
  let dir = dirname(require.resolve(name));
  while (!dir.endsWith(join("node_modules", name))) dir = dirname(dir);
  return dir;
}
const adk = rootOf(createRequire(import.meta.url), "@google/adk");
const genai = rootOf(createRequire(join(adk, "package.json")), "@google/genai");

type Interfaces = ReadonlyMap<string, ReadonlyMap<string, string>>;
/** Each interface of a generated declaration file: its members with their type. Such a file has one member to a line, four spaces in. */
function interfacesOf(...files: string[]): Interfaces {
  const out = new Map<string, Map<string, string>>();
  for (const file of files) {
    const text = readFileSync(file, "utf8").replaceAll("\r\n", "\n").replace(/^ *\/\*\*[\s\S]*?\*\/ *$/gm, "");
    for (const [, name = "", body = ""] of text.matchAll(/^(?:export )?(?:declare )?(?:interface|class) (\w+)[^{\n]*\{\n([\s\S]*?)^\}/gm)) {
      const members = [...body.matchAll(/^ {4}(?:readonly )?(\w+)\??: ([^\n]+);$/gm)].map(([, member = "", type = ""]): [string, string] => [member, type]);
      if (members.length > 0) out.set(name, new Map(members));
    }
  }
  return out;
}
const GENAI = interfacesOf(join(genai, "dist", "genai.d.ts"));
const ADK = interfacesOf(...["events/event.d.ts", "events/event_actions.d.ts", "events/compacted_event.d.ts", "models/cache_metadata.d.ts", "models/llm_response.d.ts"].map((file) => join(adk, "dist", "types", file)));
const entryOf = (type: string): string => type.replace(/\[\]$|^Array<|>$/g, "");
const typeNamed = (type: string): ReadonlyMap<string, string> | undefined => ADK.get(entryOf(type)) ?? GENAI.get(entryOf(type));
const listed: { readonly [name: string]: KnownMembers } = RECORDS;
const isList = (known: KnownMembers): known is readonly [KnownMembers] => Array.isArray(known);

const GENAI_TEXT = readFileSync(join(genai, "dist", "genai.d.ts"), "utf8");
/** A text, a number, a boolean, a list of them, or an enum. Any other type can hold an object, which would be lost. */
const isPlainType = (type: string): boolean => /^(string|number|boolean|true)$/.test(entryOf(type)) || new RegExp(`^(?:export )?declare enum ${entryOf(type)} \\{`, "m").test(GENAI_TEXT);

/** The type of each record. */
const TYPES: { [record: string]: string } = {
  citationMetadata: "CitationMetadata",
  logprobsResult: "LogprobsResult",
  videoMetadata: "VideoMetadata",
  speechMetadata: "SpeechMetadata",
  mediaResolution: "PartMediaResolution",
  audioTranscription: "Transcription",
  promptTokensDetails: "ModalityTokenCount[]",
  responseTokensDetails: "ModalityTokenCount[]",
  candidatesTokensDetails: "ModalityTokenCount[]",
  nodeInfo: "NodeInfo",
  cacheMetadata: "CacheMetadata",
  compaction: "EventCompaction",
  compactedContent: "Content",
  fileData: "FileData",
  executableCode: "ExecutableCode",
  codeExecutionResult: "CodeExecutionResult",
};
/** Records that are not one type of these packages, and why. */
const OTHER: { [record: string]: string } = {
  groundingSupports: "compared below",
  groundingMetadata: "only its supports have no event of their own; they are compared below",
  functionResponse: "only the members without an event of their own; its parts are compared below",
  mediaProcessing: "one word, not a record",
  renderUiWidgets: "declared by ADK for Python alone",
  inlineData: "its type is named Blob_2 there; its members are those of a result's extra parts, compared below",
  functionCall: "its arguments are the model's, and never changed",
  retryReport: "ADK's plugin builds it without a type (plugins/reflect_retry_tool_plugin.js)",
};

/** Where the list and the declared type differ, as paths. */
function differences(known: KnownMembers | undefined, type: string, path: string): string[] {
  if (known === undefined || typeof known !== "object") return [`${path}: no record`];
  if (isList(known) !== /\[\]$|^Array</.test(type)) return [`${path}: a list on one side only`];
  const shape = isList(known) ? known[0] : known;
  if (typeof shape !== "object" || isList(shape)) return [`${path}: no record`];
  const members: { readonly [name: string]: KnownMembers } = shape;
  const declared = typeNamed(type);
  if (declared === undefined) return [`${path}: no type ${type}`];
  const out: string[] = [];
  for (const [member, of] of declared) {
    const here = Object.hasOwn(members, member) ? members[member] : undefined;
    if (here === undefined) out.push(`${path}.${member}: declared, not listed`);
    // The parts of a summary are the conversation: they go out as they came.
    else if (here === true) {
      if (entryOf(type) !== "Part") out.push(`${path}.${member}: never changed, and not the conversation`);
    } else if (here === "plain") {
      if (!isPlainType(of)) out.push(`${path}.${member}: no plain value (${of})`);
    } else out.push(...differences(here, of, `${path}.${member}`));
  }
  // ADK for Python writes the same names in its own way.
  const camel = (name: string): string => name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
  for (const member of Object.keys(members)) if (!declared.has(camel(member))) out.push(`${path}.${member}: listed, not declared`);
  return out;
}

describe("the declared members of the records that are passed on whole", () => {
  it("every record has a type, or a reason why not", () => {
    // The event's own plain values are no records.
    expect(Object.keys(listed).filter((name) => listed[name] !== "plain" || name in OTHER).sort()).toEqual([...Object.keys(TYPES), ...Object.keys(OTHER)].sort());
  });

  it.each(Object.entries(TYPES))("%s is as %s declares it, at every depth", (record, type) => {
    expect(differences(listed[record], type, record)).toEqual([]);
  });

  it("so are the extra parts of a tool's result", () => {
    expect(differences(RECORDS.functionResponse.parts, "FunctionResponsePart[]", "parts")).toEqual([]);
  });

  it("so are the supports of a search result, and the event's plain values are plain", () => {
    expect(differences(RECORDS.groundingSupports, "GroundingSupport[]", "supports")).toEqual([]);
    expect(RECORDS.groundingMetadata.groundingSupports).toBe(RECORDS.groundingSupports);
    const homes = ["Event", "EventActions", "CompactedEvent", "LlmResponse", "Part"].map((type) => typeNamed(type) ?? new Map<string, string>());
    expect(homes.every((home) => home.size > 0)).toBe(true);
    const undeclared: string[] = [];
    for (const name of Object.keys(listed)) {
      if (listed[name] !== "plain") continue;
      const types = homes.flatMap((home) => home.get(name) ?? []);
      if (types.length === 0) undeclared.push(name);
      expect(types.filter((type) => !isPlainType(type)), name).toEqual([]);
    }
    expect(undeclared).toEqual(["candidateIndex"]); // a number of Gemini's, which ADK's types leave out
  });

  it("a member too few, one too many and a record inside a record are each found (controls)", () => {
    const [citation] = RECORDS.citationMetadata.citations;
    const { title: _title, ...few } = citation as { readonly [name: string]: KnownMembers };
    expect(differences({ citations: citation }, "CitationMetadata", "c")).toEqual(["c.citations: a list on one side only"]);
    expect(differences({ citations: [few] }, "CitationMetadata", "c")).toEqual(["c.citations.title: declared, not listed"]);
    expect(differences({ citations: [{ ...citation, extra: true }] }, "CitationMetadata", "c")).toEqual(["c.citations.extra: listed, not declared"]);
    expect(differences({ citations: "plain" }, "CitationMetadata", "c")).toEqual(["c.citations: no plain value (Citation[])"]);
    expect(isPlainType("Record<string, unknown>") || isPlainType("{ a: string; }") || isPlainType("unknown") || isPlainType("Date_2")).toBe(false);
    expect(differences({ citations: true }, "CitationMetadata", "c")).toEqual(["c.citations: never changed, and not the conversation"]);
  });
});
