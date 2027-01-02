/**
 * carried-records.ts: the records of Google and ADK that the facet passes on whole.
 * Their declared members go out as they came. A member that this version does not
 * know is not in them: a notice tells its name, once in a run (core's memberFilter).
 * With the option `carryOriginal` it stays in its place, less known forms of keys.
 */
import { type AgUnreadNotice, type JsonValue, type KnownMembers, memberFilter, publicNames, type ReadLimit, type UnreadOptions } from "@silverprotocol/core";
import { rulesForUnread } from "./failure-text.js";
import { isJsonObject } from "./json-guards.js";

type Members = { readonly [member: string]: KnownMembers };
/** Members that hold a plain value, or a list of them: an object there is one that nobody can read. */
const plain = (names: string): Members => Object.fromEntries(names.split(" ").map((name) => [name, "plain"]));
/** The conversation and data of the app, never changed. */
const whole = (names: string): Members => Object.fromEntries(names.split(" ").map((name) => [name, true]));

const PART: Members = whole(
  "audioTranscription codeExecutionResult executableCode fileData functionCall functionResponse inlineData mediaProcessing mediaResolution partMetadata speechMetadata text thought thoughtSignature toolCall toolResponse videoMetadata",
);
const MEDIA: Members = { inlineData: plain("data displayName mimeType"), fileData: plain("displayName fileUri mimeType"), mediaProcessing: "plain" };
const SUMMARY: Members = { role: "plain", parts: [PART] };
const TOKENS: KnownMembers = [plain("modality tokenCount")];
const LOGPROB = plain("logProbability token tokenId");
const SUPPORTS: KnownMembers = [{ ...plain("confidenceScores groundingChunkIndices renderedParts"), segment: plain("endIndex partIndex startIndex text") }];

/**
 * By the name they are carried under. Not here, and never changed: `toolCall` and
 * `toolResponse`, which an app may have to send back to Gemini (it refuses such a
 * part without its signature; other fields have not been tried), and what an app fills
 * (`partMetadata`, `customMetadata`, `agentState`, `output`, `route`, `setModelResponse`).
 * carried-records-declared.test.ts compares this list with the types of Google and ADK.
 */
export const RECORDS = {
  // @google/genai 1.x to 2.32.0
  citationMetadata: { citations: [{ ...plain("endIndex license startIndex title uri"), publicationDate: plain("day month year") }] },
  logprobsResult: { chosenCandidates: [LOGPROB], topCandidates: [{ candidates: [LOGPROB] }], logProbabilitySum: "plain" },
  groundingSupports: SUPPORTS,
  groundingMetadata: { groundingSupports: SUPPORTS, ...plain("imageSearchQueries retrievalQueries webSearchQueries") },
  videoMetadata: plain("endOffset fps startOffset"),
  speechMetadata: plain("speaker style"),
  mediaResolution: plain("level numTokens"),
  mediaProcessing: "plain",
  audioTranscription: { ...plain("endOffset finished languageCode speakerLabel startOffset text"), words: [plain("endOffset startOffset word")] },
  promptTokensDetails: TOKENS,
  responseTokensDetails: TOKENS,
  candidatesTokensDetails: TOKENS,
  functionResponse: { ...plain("id name scheduling thoughtSignature willContinue"), ...whole("response"), parts: [MEDIA] },
  // A part that lacks what the package needs of it, and the call that a question of ADK's is about.
  functionCall: { ...plain("id name willContinue"), ...whole("args partialArgs") },
  inlineData: MEDIA["inlineData"] ?? true,
  fileData: MEDIA["fileData"] ?? true,
  executableCode: plain("code id language"),
  codeExecutionResult: plain("id outcome output"),
  // @google/adk 1.0.0 to 2.7.0
  nodeInfo: plain("messageAsOutput outputFor path"),
  cacheMetadata: plain("cacheName contentsCount createdAt expireTime fingerprint invocationsUsed"),
  // ADK for Python writes a stored one with names of its own.
  compaction: { ...plain("startTimestamp endTimestamp start_timestamp end_timestamp"), compactedContent: SUMMARY, compacted_content: SUMMARY },
  compactedContent: SUMMARY,
  renderUiWidgets: [{ ...plain("id provider"), payload: true }],
  // What ADK's retry plugin gives in the place of a failed tool's answer (plugins/reflect_retry_tool_plugin.js).
  retryReport: plain("error_details error_type reflection_guidance response_type retry_count"),
  // The event's own plain values.
  ...plain("avgLogprobs branch cacheCreationTokenCount candidateIndex endOfAgent endTime interactionId isCompacted isScratchpad isolationScope modelVersion rewindBeforeInvocationId startTime"),
} as const satisfies Members;
const listed: Members = RECORDS;

/** Whether a part of a tool's response is of a kind that this version does not know. The tool wrote it: ADK puts none there. */
const isNewKind = (part: JsonValue): boolean => isJsonObject(part) && Object.keys(part).length > 0 && !Object.keys(part).some((name) => Object.hasOwn(MEDIA, name));

/** What all pieces of one event share: the limit for its long texts, and the reader of its records. */
export interface EventReader extends ReadLimit {
  /** The members of a carry without what nobody knows in a record of the framework; everything else, an app's own data
   *  included, as it is. */
  readonly records: (members: JsonValue) => JsonValue;
  /** One such record alone. */
  readonly record: (name: keyof typeof RECORDS, value: JsonValue) => JsonValue;
  /** For core's unreadNotice and unreadBlock: what the app asked for, and the event's limit. */
  readonly unread: UnreadOptions;
}

/** One reader for each event. `tell` gets a notice for each name that this run has not told yet. */
export function eventReaders(carryErrorText: boolean, carryOriginal: boolean, tell: (notice: AgUnreadNotice) => void): (limit: ReadLimit) => EventReader {
  const filter = memberFilter({ ...rulesForUnread(carryErrorText), carryOriginal });
  /** The versions of the stored files, by the names that the app gave them. Anything but a number is no version. Its file's
   *  name is not told, since it is the app's. */
  const versionsOf = (delta: JsonValue, limit: ReadLimit): JsonValue | undefined => {
    const odd = isJsonObject(delta) ? Object.fromEntries(Object.entries(delta).filter(([, version]) => typeof version !== "number")) : delta;
    if (isJsonObject(odd) && Object.keys(odd).length === 0) return delta;
    // A list is none of the forms that the member has, so the filter treats it as a wrong one, whatever it holds.
    const { value, notices } = filter("event", { artifactDelta: [odd] }, { artifactDelta: {} }, { limit });
    notices.forEach(tell);
    const [kept] = isJsonObject(value) && Array.isArray(value["artifactDelta"]) ? value["artifactDelta"] : [];
    if (!isJsonObject(delta)) return kept;
    // The filter has read the names, too. Beside all the files, a read one needs a number of its own.
    const [readName, nameOf] = [publicNames(isJsonObject(odd) ? odd : {}), publicNames(delta)];
    const entries = Object.entries(delta).flatMap(([name, version]): [string, JsonValue][] => {
      if (typeof version === "number") return [[name, version]];
      const read = readName(name);
      return isJsonObject(kept) && Object.hasOwn(kept, read) ? [[nameOf(name), kept[read] ?? null]] : [];
    });
    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
  };
  return (limit) => {
    const reader = Object.assign(limit, {
      unread: { ...rulesForUnread(carryErrorText), carryOriginal, limit },
      records(given: JsonValue): JsonValue {
        if (!isJsonObject(given)) return given;
        const members = Object.fromEntries(
          Object.entries(given).flatMap(([name, value]): [string, JsonValue][] => {
            const own = name === "artifactDelta" ? versionsOf(value, limit) : value;
            return own === undefined ? [] : [[name, own]];
          }),
        );
        const known = Object.entries(members).map(([name, value]): [string, KnownMembers] => [
          name,
          // ADK's older summaries are a plain text.
          !Object.hasOwn(listed, name) || (name === "compactedContent" && typeof value === "string") ? true : (listed[name] ?? true),
        ]);
        // Such parts are not for the filter, which knows Google's alone, and drops what is no part. So they wait in a row, and an
        // empty one, which no given part of theirs is, keeps each place.
        const response = members["functionResponse"];
        const parts = isJsonObject(response) && Array.isArray(response["parts"]) ? response["parts"] : [];
        const waiting = parts.filter(isNewKind);
        const asked = waiting.length > 0 && isJsonObject(response) ? { ...members, functionResponse: { ...response, parts: parts.flatMap((part) => (isNewKind(part) ? [{}] : isJsonObject(part) && Object.keys(part).length === 0 ? [] : [part])) } } : members;
        const { value, notices } = filter("event", asked, Object.fromEntries(known), { limit });
        notices.forEach(tell);
        const read = asked !== members && isJsonObject(value) ? value["functionResponse"] : undefined;
        if (!isJsonObject(value) || !isJsonObject(read) || !Array.isArray(read["parts"])) return value;
        const isPlace = (part: JsonValue): boolean => isJsonObject(part) && Object.keys(part).length === 0;
        return { ...value, functionResponse: { ...read, parts: read["parts"].map((part) => (isPlace(part) ? (waiting.shift() ?? part) : part)) } };
      },
      record(name: keyof typeof RECORDS, value: JsonValue): JsonValue {
        const read = reader.records({ [name]: value });
        return (isJsonObject(read) ? read[name] : undefined) ?? {};
      },
    });
    return reader;
  };
}
