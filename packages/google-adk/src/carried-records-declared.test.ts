/**
 * The list of declared members in carried-records.ts against the types of the installed
 * @google/adk and @google/genai. A member that Google or ADK adds, and that the list
 * lacks, would be read as unknown and its content changed; one they drop stands there
 * for nothing. Either is a difference, and so is a record that turns up inside another.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { RECORDS, type RecordShape } from "./carried-records.js";

/** The folder a package is installed in. */
function rootOf(require: NodeJS.Require, name: string): string {
  let dir = dirname(require.resolve(name));
  while (!dir.endsWith(join("node_modules", name))) dir = dirname(dir);
  return dir;
}
const adk = rootOf(createRequire(import.meta.url), "@google/adk");
const genai = rootOf(createRequire(join(adk, "package.json")), "@google/genai");

type Interfaces = ReadonlyMap<string, ReadonlyMap<string, string>>;
/** Each interface of a generated declaration file: its members with the name of their type, a list by the type of
 *  its entries. Such a file has one member to a line, four spaces in. */
function interfacesOf(...files: string[]): Interfaces {
  const out = new Map<string, Map<string, string>>();
  for (const file of files) {
    const text = readFileSync(file, "utf8").replaceAll("\r\n", "\n").replace(/^ *\/\*\*[\s\S]*?\*\/ *$/gm, "");
    for (const [, name = "", body = ""] of text.matchAll(/^(?:export )?(?:declare )?(?:interface|class) (\w+)[^{\n]*\{\n([\s\S]*?)^\}/gm)) {
      const members = [...body.matchAll(/^ {4}(?:readonly )?(\w+)\??: ([^\n]+);$/gm)].map(([, member = "", type = ""]): [string, string] => [member, type.replace(/\[\]$|^Array<|>$/g, "")]);
      if (members.length > 0) out.set(name, new Map(members));
    }
  }
  return out;
}
const GENAI = interfacesOf(join(genai, "dist", "genai.d.ts"));
const ADK = interfacesOf(...["events/event.d.ts", "events/event_actions.d.ts", "models/cache_metadata.d.ts"].map((file) => join(adk, "dist", "types", file)));
const typeNamed = (name: string): ReadonlyMap<string, string> | undefined => ADK.get(name) ?? GENAI.get(name);

/** The type of each record. */
const TYPES: { [record: string]: string } = {
  citationMetadata: "CitationMetadata",
  videoMetadata: "VideoMetadata",
  speechMetadata: "SpeechMetadata",
  mediaResolution: "PartMediaResolution",
  audioTranscription: "Transcription",
  nodeInfo: "NodeInfo",
  compactedContent: "Content",
  fileData: "FileData",
  executableCode: "ExecutableCode",
  codeExecutionResult: "CodeExecutionResult",
  promptTokensDetails: "ModalityTokenCount",
  responseTokensDetails: "ModalityTokenCount",
};
/** Records that are not one type of these packages, and why. */
const OTHER: { [record: string]: string } = {
  functionResponse: "only the members without an event of their own; its parts are compared below",
  mediaProcessing: "one word, not a record",
  renderUiWidgets: "declared by ADK for Python alone",
  inlineData: "its type is named Blob_2 there; its members are those of a result's extra parts, compared below",
  functionCall: "its arguments are the model's, and never changed",
  confirmationArgs: "ADK builds them without a type (agents/functions.js)",
  ...Object.fromEntries("branch isolationScope interactionId modelVersion candidateIndex isScratchpad startTime endTime endOfAgent rewindBeforeInvocationId".split(" ").map((name) => [name, "a plain value, not a record"])),
};

/** Where the list and the declared type differ, as paths. */
function differences(shape: RecordShape, type: string, path: string): string[] {
  const declared = typeNamed(type);
  if (declared === undefined) return [`${path}: no type ${type}`];
  const out: string[] = [];
  for (const [member, of] of declared) {
    const listed = Object.hasOwn(shape, member) ? shape[member] : undefined;
    if (listed === undefined) out.push(`${path}.${member}: declared, not listed`);
    // The parts of a summary are the conversation: they go out as they came.
    else if (listed === "whole") {
      if (type !== "Part") out.push(`${path}.${member}: never changed, and not the conversation`);
    } else if (listed === true) {
      if (typeNamed(of) !== undefined) out.push(`${path}.${member}: a record of its own (${of})`);
    } else out.push(...differences(listed, of, `${path}.${member}`));
  }
  for (const member of Object.keys(shape)) if (!declared.has(member)) out.push(`${path}.${member}: listed, not declared`);
  return out;
}

describe("the declared members of the records that are passed on whole", () => {
  it("every record has a type, or a reason why not", () => {
    expect(Object.keys(RECORDS).sort()).toEqual([...Object.keys(TYPES), ...Object.keys(OTHER)].sort());
  });

  it.each(Object.entries(TYPES))("%s is as %s declares it, at every depth", (record, type) => {
    expect(differences(RECORDS[record] as RecordShape, type, record)).toEqual([]);
  });

  it("so are the extra parts of a tool's result", () => {
    expect(differences((RECORDS["functionResponse"] as RecordShape)["parts"] as RecordShape, "FunctionResponsePart", "parts")).toEqual([]);
  });

  it("a member too few, one too many and a record inside a record are each found (controls)", () => {
    const list = RECORDS["citationMetadata"] as { citations: RecordShape };
    const { title: _title, ...few } = list.citations;
    expect(differences({ citations: few }, "CitationMetadata", "c")).toEqual(["c.citations.title: declared, not listed"]);
    expect(differences({ citations: { ...list.citations, extra: true } }, "CitationMetadata", "c")).toEqual(["c.citations.extra: listed, not declared"]);
    expect(differences({ citations: true }, "CitationMetadata", "c")).toEqual(["c.citations: a record of its own (Citation)"]);
    expect(differences({ citations: "whole" }, "CitationMetadata", "c")).toEqual(["c.citations: never changed, and not the conversation"]);
  });
});
