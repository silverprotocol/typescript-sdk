/**
 * Reading an ADK event: what it holds that is empty, that has a type the package
 * does not read, or that the package does not know. Internal to
 * @silverprotocol/google-adk (not part of its package exports).
 *
 * The facet reads an event member by member. {@link readableEvent} leaves out
 * the members it could not read, so that none of them costs the event or makes
 * an event that breaks the schema. A part of which the facet can map nothing
 * ({@link isUnknownPart}) is told by its kind. SPEC.md §8.0
 * (graceful degradation) forbids leaving something out without a sign: {@link
 * holdsUnknownNative} finds what the package has no name for beside what it
 * knows, and {@link emitUnknownNative} is the one place that says on the wire
 * that something was left out.
 */
import type { JsonValue, StreamAssembler } from "@silverprotocol/core";
import { isJsonObject } from "./json-guards.js";

/** The one text about it. It names no member and holds nothing of the event. */
export const UNKNOWN_NATIVE_MESSAGE =
  "One or more values from the framework were left out, because this version cannot represent them.";

/** The types a member can be bound to. "scalar" is anything but a list or an object. */
type Kind = "string" | "boolean" | "number" | "list" | "object" | "scalar";

/** The members an object of an ADK event is known to have, and the objects
 *  inside it that the facet reads member by member. A member whose object the
 *  facet carries whole, leaves out whole, or reduces by a rule of its own, is
 *  not looked into. */
interface Shape {
  /** Each known member, with its type where the facet reads that type alone: a
   *  member of another type is left out. Absent: every member is known. */
  readonly known?: ReadonlyMap<string, Kind | undefined>;
  readonly inside?: { readonly [member: string]: Inner };
}
interface Inner {
  readonly shape: Shape;
  /** The objects are parts, and one of which nothing can be mapped is carried whole. */
  readonly parts?: true;
  /** The member is a list of such objects, or a map from an id to one. */
  readonly many?: "list" | "map";
  /** A value that is no object is carried as it came, and not left out. */
  readonly elseCarried?: true;
  /** What is left out for its type raises no sign: a wrong count of tokens is
   *  nothing to tell a person about. */
  readonly quiet?: true;
}

const KINDS: { readonly [mark: string]: Kind } = {
  s: "string",
  b: "boolean",
  n: "number",
  l: "list",
  o: "object",
  v: "scalar",
};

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
const SAFETY = "category=s overwrittenThreshold probability=s probabilityScore score=n severity severityScore";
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
      shape: leaf("id=s name=s parts response=o scheduling thoughtSignature willContinue"),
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
    "actions attemptCount author=s avgLogprobs branch cacheCreationTokenCount cacheMetadata candidateIndex citationMetadata compactedContent content customMetadata custom_metadata endTime errorCode=v errorMessage errorType error_message finishReason=v goAway groundingMetadata id inputTranscription interactionId interrupted=b invocationId=s isCompacted isNodeError isScratchpad isolationScope liveSessionId liveSessionResumptionUpdate logprobsResult longRunningToolIds=l modelVersion nodeInfo output outputTranscription partial=b promptFeedback route safetyRatings startTime timestamp turnComplete=b usageMetadata",
  ),
  inside: {
    content: { shape: { known: names("parts role"), inside: { parts: { shape: PART, many: "list", parts: true } } } },
    actions: {
      shape: {
        known: names(
          "agentState artifactDelta compaction endOfAgent escalate=b renderUiWidgets requestedAuthConfigs requestedToolConfirmations rewindBeforeInvocationId setModelResponse skipSummarization stateDelta transferToAgent=s",
        ),
        inside: {
          requestedAuthConfigs: { shape: {}, many: "map" },
          requestedToolConfirmations: { shape: leaf("confirmed hint=s payload"), many: "map" },
        },
      },
    },
    usageMetadata: {
      quiet: true,
      shape: {
        known: names(
          "cacheTokensDetails cachedContentTokenCount=n candidatesTokenCount=n candidatesTokensDetails initialPromptTokenCount promptTokenCount=n promptTokensDetails responseTokenCount=n responseTokensDetails serviceTier thoughtsTokenCount=n toolUsePromptTokenCount=n toolUsePromptTokensDetails totalTokenCount=n trafficType",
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
            many: "list",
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
            many: "list",
            shape: {
              known: names("confidenceScores groundingChunkIndices renderedParts segment"),
              inside: { segment: { shape: leaf("endIndex partIndex startIndex text"), elseCarried: true } },
            },
          },
          searchEntryPoint: { shape: leaf("renderedContent=s sdkBlob") },
        },
      },
    },
    // Read for the relay's entries alone, which the facet does not carry.
    custom_metadata: { shape: leaf("a2a:context_id a2a:error a2a:request a2a:response a2a:task_id") },
    // Carried whole, so any member of it is known.
    nodeInfo: { shape: {}, elseCarried: true },
    inputTranscription: TRANSCRIPTION,
    outputTranscription: TRANSCRIPTION,
    promptFeedback: {
      shape: { known: names("blockReason=s blockReasonMessage safetyRatings"), inside: { safetyRatings: { shape: leaf(`blocked=b ${SAFETY}`), many: "list" } } },
    },
    safetyRatings: { shape: leaf(`blocked=b ${SAFETY}`), many: "list" },
  },
};

/** Whether a value holds nothing: a serializer that keeps None writes null, and
 *  an empty text, list or object says nothing. */
function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return true;
  return typeof value === "object" && Object.keys(value).length === 0;
}

function isOfKind(value: unknown, kind: Kind): boolean {
  switch (kind) {
    case "list":
      return Array.isArray(value);
    case "object":
      return isJsonObject(value);
    case "scalar":
      return typeof value !== "object";
    default:
      return typeof value === kind;
  }
}

/** What {@link readableEvent} makes of an event. */
export interface ReadableEvent {
  readonly event: JsonValue;
  /** A member that held something was left out, for its type. */
  readonly leftOut: boolean;
}

/** An ADK event as the facet can read it: a member that is null reads as one
 *  that is absent, and so does a known member of a type the facet does not read.
 *
 *  ADK-Python writes null for every member it has no value for (unless told not
 *  to), while ADK-JS leaves such a member out: without this an empty member
 *  would cost the event, or map as if it held something.
 *
 *  It reaches the objects the facet reads member by member, and a node's
 *  `nodeInfo`. What an app or a tool wrote is not touched (arguments, responses,
 *  state, metadata): a null there is a value. An entry of a list or a map that
 *  is no object becomes one without members, so that every other entry keeps its
 *  place; a part that is no object is an unknown one, and stays. The argument is not changed, and an event that can be read as it is
 *  is returned itself. */
export function readableEvent(event: JsonValue): ReadableEvent {
  let leftOut = false;
  const note = (value: JsonValue, quiet: boolean): void => {
    if (!quiet && !isEmpty(value)) leftOut = true;
  };
  const object = (value: { readonly [k: string]: JsonValue }, shape: Shape, quiet: boolean): JsonValue => {
    let changed = false;
    const kept: Array<[string, JsonValue]> = [];
    for (const [name, member] of Object.entries(value)) {
      const kind = shape.known?.get(name);
      if (member === null || (kind !== undefined && !isOfKind(member, kind))) {
        note(member, quiet);
        changed = true;
        continue;
      }
      const inner = shape.inside !== undefined && Object.hasOwn(shape.inside, name) ? shape.inside[name] : undefined;
      const read = inner === undefined ? member : inside(member, inner);
      if (read !== member) changed = true;
      if (read !== undefined) kept.push([name, read]);
    }
    return changed ? Object.fromEntries(kept) : value;
  };
  const inside = (value: JsonValue, { shape, many, elseCarried, parts, quiet: noSign }: Inner): JsonValue | undefined => {
    const quiet = noSign === true;
    const entry = (item: JsonValue): JsonValue => {
      if (isJsonObject(item)) return object(item, shape, quiet);
      if (parts === true && isUnknownPart(item)) return item;
      note(item, quiet);
      return {};
    };
    if (many === "list" && Array.isArray(value)) {
      const items = value.map(entry);
      return items.some((item, i) => item !== value[i]) ? items : value;
    }
    if (many === "map" && isJsonObject(value)) {
      const entries = Object.entries(value).map(([key, item]): [string, JsonValue] => [key, entry(item)]);
      return entries.some(([key, item]) => item !== value[key]) ? Object.fromEntries(entries) : value;
    }
    if (many === undefined && isJsonObject(value)) return object(value, shape, quiet);
    if (elseCarried === true) return value;
    note(value, quiet);
    return undefined;
  };
  const read = isJsonObject(event) ? object(event, EVENT, false) : event;
  return { event: read, leftOut };
}

/** Whether an object of a shape holds a member the shape does not know. */
function holdsUnknown(value: unknown, { shape, many, parts }: Inner): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (many !== undefined) return Object.values(value).some((item) => !(parts === true && isUnknownPart(item)) && holdsUnknown(item, { shape }));
  if (!isJsonObject(value)) return false;
  return Object.entries(value).some(([name, member]) => {
    if (isEmpty(member)) return false;
    if (shape.known !== undefined && !shape.known.has(name)) return true;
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

/** The name of an unknown part's kind: the member that holds what it is. */
export function kindOfPart(part: JsonValue): string | undefined {
  return isJsonObject(part) ? Object.entries(part).find(([name, member]) => !isEmpty(member) && PART.known?.has(name) !== true)?.[0] : undefined;
}

/** Whether an ADK event holds, beside what the package knows, a member it does not know. */
export function holdsUnknownNative(event: unknown): boolean {
  return holdsUnknown(event, { shape: EVENT });
}

/** Say on the wire that something was left out: the non-terminal `error` event
 *  with the one fixed text. */
export function emitUnknownNative(a: StreamAssembler, turnId: string | undefined): void {
  a.emit({ type: "error", ...(turnId !== undefined ? { turnId } : {}), message: UNKNOWN_NATIVE_MESSAGE });
}
