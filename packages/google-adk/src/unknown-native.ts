/**
 * What an ADK event holds that this package does not know. Internal to
 * @silverprotocol/google-adk (not part of its package exports).
 *
 * SPEC.md §8.0 (graceful degradation) forbids leaving something out without a
 * sign. A part of which the facet can map nothing ({@link isUnknownPart}) is
 * carried as it came, less credentials. Beside known members the facet reads an
 * event member by member, so a member it has no name for, or a value of a type
 * it does not read, is left out: {@link holdsUnknownNative} finds both in one
 * place, and {@link emitUnknownNative} is the one place that says so on the
 * wire.
 */
import type { StreamAssembler } from "@silverprotocol/core";
import { isJsonObject } from "./json-guards.js";

/** The one text about it. It names no member and holds nothing of the event. */
export const UNKNOWN_NATIVE_MESSAGE =
  "One or more values from the framework were left out, because this version cannot represent them.";

/** The types a member can be bound to: a string, a boolean, a list, an object,
 *  anything but a list or an object, or anything but an object. */
type Kind = "string" | "boolean" | "list" | "object" | "scalar" | "flat";

/** The members an object of an ADK event is known to have, and the objects
 *  inside it that the facet reads member by member. A member whose object the
 *  facet carries whole, leaves out whole, or reduces by a rule of its own, is
 *  not looked into. */
interface Shape {
  /** Each known member, with its type where the facet reads that type alone and
   *  would leave out any other. Absent: every member is known. */
  readonly known?: ReadonlyMap<string, Kind | undefined>;
  readonly inside?: { readonly [member: string]: Inner };
}
interface Inner {
  readonly shape: Shape;
  /** The objects are parts, and one of which nothing can be mapped is carried whole. */
  readonly parts?: true;
  /** The member is a list of such objects, or a map from an id to one. */
  readonly many?: true;
  /** A value that is no object is carried as it came. */
  readonly elseCarried?: true;
}

const KINDS: { readonly [mark: string]: Kind } = { s: "string", b: "boolean", l: "list", o: "object", v: "scalar", f: "flat" };

/** Read a list of member names, each `name` or `name=mark` (see KINDS). */
const names = (list: string): ReadonlyMap<string, Kind | undefined> =>
  new Map(
    list.split(" ").map((entry): [string, Kind | undefined] => {
      const [name = "", mark = ""] = entry.split("=");
      return [name, KINDS[mark]];
    }),
  );
const leaf = (list: string): Shape => ({ known: names(list) });

// The members below are those that `@google/adk` 1.0.0 to 2.7.0 and the
// `@google/genai` versions they install declare, and those this package reads
// besides. A declared member that the facet leaves out is known here too, and
// raises no sign.
const SAFETY = "category overwrittenThreshold probability probabilityScore score severity severityScore";
const TRANSCRIPTION: Inner = {
  shape: leaf("endOffset finished=b languageCode speakerLabel startOffset text=s words"),
};

const PART: Shape = {
  known: names(
    "audioTranscription codeExecutionResult executableCode fileData functionCall functionResponse inlineData mediaProcessing mediaResolution partMetadata speechMetadata text=s thought=b thoughtSignature=s toolCall toolResponse videoMetadata",
  ),
  inside: {
    functionCall: { shape: leaf("args id=s name partialArgs willContinue"), elseCarried: true },
    functionResponse: {
      shape: leaf("id name parts response=o scheduling thoughtSignature willContinue"),
      elseCarried: true,
    },
    inlineData: { shape: leaf("data displayName=s mimeType"), elseCarried: true },
    fileData: { shape: leaf("displayName=s fileUri mimeType=s"), elseCarried: true },
    executableCode: { shape: leaf("code id language=s"), elseCarried: true },
    codeExecutionResult: { shape: leaf("id outcome=s output=s"), elseCarried: true },
  },
};

const EVENT: Shape = {
  known: names(
    "actions author=s avgLogprobs branch cacheCreationTokenCount cacheMetadata candidateIndex citationMetadata compactedContent content customMetadata custom_metadata endTime errorCode=v errorMessage error_message finishReason=v goAway groundingMetadata id inputTranscription interactionId interrupted=b invocationId=s isCompacted isScratchpad isolationScope liveSessionId liveSessionResumptionUpdate logprobsResult longRunningToolIds=l modelVersion nodeInfo output outputTranscription partial=b promptFeedback route safetyRatings startTime timestamp turnComplete=b usageMetadata",
  ),
  inside: {
    content: { shape: { known: names("parts role"), inside: { parts: { shape: PART, many: true, parts: true } } } },
    actions: {
      shape: {
        known: names(
          "agentState artifactDelta compaction endOfAgent escalate=b renderUiWidgets requestedAuthConfigs requestedToolConfirmations rewindBeforeInvocationId setModelResponse skipSummarization stateDelta transferToAgent",
        ),
        inside: {
          requestedAuthConfigs: { shape: {}, many: true },
          requestedToolConfirmations: { shape: leaf("confirmed hint payload"), many: true },
        },
      },
    },
    usageMetadata: {
      shape: {
        known: names(
          "cacheTokensDetails cachedContentTokenCount=f candidatesTokenCount=f candidatesTokensDetails initialPromptTokenCount promptTokenCount=f promptTokensDetails responseTokenCount=f responseTokensDetails serviceTier thoughtsTokenCount=f toolUsePromptTokenCount=f toolUsePromptTokensDetails totalTokenCount=f trafficType",
        ),
      },
    },
    groundingMetadata: {
      shape: {
        known: names(
          "googleMapsWidgetContextToken groundingChunks groundingSupports imageSearchQueries retrievalMetadata retrievalQueries searchEntryPoint sourceFlaggingUris webSearchQueries",
        ),
        inside: {
          groundingChunks: {
            many: true,
            shape: {
              known: names("image maps retrievedContext web"),
              inside: {
                web: { shape: leaf("domain title=s uri=s") },
                retrievedContext: {
                  shape: leaf("customMetadata documentName fileSearchStore mediaId pageNumber ragChunk text title=s uri=s"),
                },
                maps: { shape: leaf("placeAnswerSources placeId=s route text title=s uri=s") },
                image: { shape: leaf("domain imageUri=s sourceUri=s title=s") },
              },
            },
          },
          groundingSupports: {
            many: true,
            shape: {
              known: names("confidenceScores groundingChunkIndices renderedParts segment"),
              inside: { segment: { shape: leaf("endIndex partIndex startIndex text"), elseCarried: true } },
            },
          },
          searchEntryPoint: { shape: leaf("renderedContent sdkBlob") },
        },
      },
    },
    // Read for the relay's entries alone, which the facet does not carry.
    custom_metadata: { shape: leaf("a2a:context_id a2a:error a2a:request a2a:response a2a:task_id") },
    inputTranscription: TRANSCRIPTION,
    outputTranscription: TRANSCRIPTION,
    promptFeedback: {
      shape: { known: names("blockReason blockReasonMessage safetyRatings"), inside: { safetyRatings: { shape: leaf(`blocked ${SAFETY}`), many: true } } },
    },
    safetyRatings: { shape: leaf(`blocked=b ${SAFETY}`), many: true },
  },
};

/** Whether a value holds nothing: a serializer that keeps None writes null, and
 *  an empty text, list or object says nothing. */
function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return true;
  return typeof value === "object" && Object.keys(value).length === 0;
}

function isOfKind(value: unknown, kind: Kind): boolean {
  if (kind === "list") return Array.isArray(value);
  if (kind === "object") return isJsonObject(value);
  if (kind === "scalar") return typeof value !== "object";
  if (kind === "flat") return !isJsonObject(value);
  return typeof value === kind;
}

/** Whether a value that should be an object of a shape holds something the facet
 *  leaves out: a member the shape does not know, a member of another type than
 *  the facet reads, or a value that is no object at all. */
function holdsUnknown(value: unknown, { shape, many, elseCarried, parts }: Inner): boolean {
  if (isEmpty(value)) return false;
  if (many === true) {
    if (typeof value !== "object" || value === null) return true;
    return Object.values(value).some((item) => !(parts === true && isUnknownPart(item)) && holdsUnknown(item, { shape }));
  }
  if (!isJsonObject(value)) return elseCarried !== true;
  return Object.entries(value).some(([name, member]) => {
    if (isEmpty(member)) return false;
    if (shape.known !== undefined && !shape.known.has(name)) return true;
    const kind = shape.known?.get(name);
    if (kind !== undefined && !isOfKind(member, kind)) return true;
    const inner = shape.inside !== undefined && Object.hasOwn(shape.inside, name) ? shape.inside[name] : undefined;
    return inner !== undefined && holdsUnknown(member, inner);
  });
}

/** Whether a part holds something, and nothing the facet maps: it is no object, or
 *  it has no known member besides the two that only qualify a text. */
export function isUnknownPart(part: unknown): boolean {
  if (isEmpty(part)) return false;
  if (!isJsonObject(part)) return true;
  const held = Object.entries(part).filter(([, member]) => !isEmpty(member));
  const maps = ([name]: [string, unknown]): boolean => name !== "thought" && name !== "thoughtSignature" && PART.known?.has(name) === true;
  return !held.some(maps) && held.some(([name]) => PART.known?.has(name) !== true);
}

/** Whether an ADK event holds, beside what the package knows, a member it does
 *  not know, or a known member whose value it cannot read. */
export function holdsUnknownNative(event: unknown): boolean {
  return holdsUnknown(event, { shape: EVENT });
}

/** Say on the wire that something was left out: the non-terminal `error` event
 *  with the one fixed text. */
export function emitUnknownNative(a: StreamAssembler, turnId: string | undefined): void {
  a.emit({ type: "error", ...(turnId !== undefined ? { turnId } : {}), message: UNKNOWN_NATIVE_MESSAGE });
}
