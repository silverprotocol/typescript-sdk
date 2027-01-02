/**
 * carried-records.ts: the records of Google and ADK that the facet passes on whole.
 * Their declared members go out as they came. A member that this version does not
 * know is one the facet can't read, wherever it stands in the record, and goes out as
 * any other such value does (unreadNative). It is not left out: a client may know it.
 */
import { type JsonValue, publicNames, type ReadLimit } from "@silverprotocol/core";
import { unreadNative } from "./failure-text.js";
import { isJsonObject } from "./json-guards.js";

/** The declared members of a record: `true` for a plain value or a list of them, which goes out as it came, while
 *  an object in its place is read as unknown; "whole" for the conversation and data of the app, never changed. */
export interface RecordShape {
  readonly [member: string]: true | "whole" | RecordShape;
}
const leaf = (names: string): RecordShape => Object.fromEntries(names.split(" ").map((name) => [name, true]));
const whole = (names: string): RecordShape => Object.fromEntries(names.split(" ").map((name) => [name, "whole"]));

const PART: RecordShape = whole(
  "audioTranscription codeExecutionResult executableCode fileData functionCall functionResponse inlineData mediaProcessing mediaResolution partMetadata speechMetadata text thought thoughtSignature toolCall toolResponse videoMetadata",
);
const TOKENS = leaf("modality tokenCount");
const MEDIA: RecordShape = { inlineData: leaf("data displayName mimeType"), fileData: leaf("displayName fileUri mimeType"), mediaProcessing: true };

/**
 * By the name they are carried under. Not here, and never changed: `toolCall` and
 * `toolResponse`, which an app may have to send back to Gemini (it refuses such a
 * part without its signature; other fields have not been tried), and what an app fills
 * (`partMetadata`, `customMetadata`, `agentState`, `output`).
 * carried-records-declared.test.ts compares this list with the types of Google and ADK.
 */
export const RECORDS: RecordShape = {
  // @google/genai 1.x to 2.32.0
  citationMetadata: { citations: { ...leaf("endIndex license startIndex title uri"), publicationDate: leaf("day month year") } },
  videoMetadata: leaf("endOffset fps startOffset"),
  speechMetadata: leaf("speaker style"),
  mediaResolution: leaf("level numTokens"),
  mediaProcessing: true,
  audioTranscription: { ...leaf("endOffset finished languageCode speakerLabel startOffset text"), words: leaf("endOffset startOffset word") },
  functionResponse: { ...leaf("id name scheduling thoughtSignature willContinue"), ...whole("response"), parts: MEDIA },
  // A part that lacks a member it must have.
  functionCall: { ...leaf("id name willContinue"), ...whole("args partialArgs") },
  ...MEDIA,
  executableCode: leaf("code id language"),
  codeExecutionResult: leaf("id outcome output"),
  promptTokensDetails: TOKENS,
  responseTokensDetails: TOKENS,
  ...leaf("branch isolationScope interactionId modelVersion candidateIndex isScratchpad startTime endTime endOfAgent rewindBeforeInvocationId"),
  // @google/adk 1.0.0 to 2.7.0
  // The arguments with which ADK asks for a yes (agents/functions.js). They are its own, and hold those of the model's call.
  confirmationArgs: { originalFunctionCall: { ...leaf("id name"), ...whole("args") }, toolConfirmation: { ...leaf("confirmed"), ...whole("hint payload") } },
  nodeInfo: leaf("messageAsOutput outputFor path"),
  compactedContent: { role: true, parts: PART },
  renderUiWidgets: { ...leaf("id provider"), ...whole("payload") },
};

const isPlain = (value: JsonValue): boolean => (Array.isArray(value) ? value.every(isPlain) : !isJsonObject(value));

/** The value of a record, or of each record in a list: itself when it holds declared members only. */
function read(value: JsonValue, shape: RecordShape, limit: ReadLimit): JsonValue {
  if (Array.isArray(value)) {
    const out = value.map((v) => read(v, shape, limit));
    return out.some((v, i) => v !== value[i]) ? out : value;
  }
  // A text where a record is declared.
  if (typeof value === "string") return unreadNative(value, limit);
  if (!isJsonObject(value)) return value;
  let changed = false;
  const nameOf = publicNames(value); // once for the whole record, so that no two members fall together
  const out: Array<[string, JsonValue]> = [];
  for (const [key, member] of Object.entries(value)) {
    const inner = Object.hasOwn(shape, key) ? shape[key] : undefined;
    // ADK's older summaries are a plain text.
    if (inner === "whole" || (inner === true && isPlain(member)) || (key === "compactedContent" && typeof member === "string")) out.push([key, member]);
    else if (inner !== undefined && inner !== true) {
      const next = read(member, inner, limit);
      if (next !== member) changed = true;
      out.push([key, next]);
    } else {
      // Read with its name: a member named like a credential is left out.
      const shown = unreadNative({ [key]: member }, limit);
      changed = true;
      if (isJsonObject(shown)) out.push(...Object.values(shown).map((one): [string, JsonValue] => [nameOf(key), one]));
    }
  }
  return changed ? Object.fromEntries(out) : value;
}

/** The members of a carry: each record of the framework in it read by its declared members, and everything
 *  else, an app's own data included, as it is. */
export function withReadRecords(members: JsonValue, limit: ReadLimit): JsonValue {
  if (!isJsonObject(members)) return members;
  const names = Object.keys(members);
  return read(members, Object.fromEntries(names.map((name) => [name, Object.hasOwn(RECORDS, name) ? (RECORDS[name] ?? "whole") : "whole"])), limit);
}
