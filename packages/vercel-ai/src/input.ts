/**
 * From an AgJSON input to what `streamText` takes. Nothing here starts a run, stores anything or asks a model: the app
 * does. What can't be applied is named with its place in the input, and the answers to a pause become one message or none.
 *
 * What is open is read from the AI SDK's own messages, as the app stored them, because `streamText` goes on from them.
 */
import {
  type AgAnswerCheck,
  type AgConverted,
  type AgGiven,
  type AgGranted,
  type AgHostWord,
  type AgInputConverter,
  type AgInputLeftOut,
  type AgInputPath,
  type AgInputRefused,
  AgInputRefusedError,
  askedAgain,
  type AgInputSupport,
  type AgInputToolResult,
  type AgMessage,
  type AgPausedAsk,
  type AgPendingAsk,
  AgRunConfig,
  type AgSettledBy,
  checkAnswerSet,
  copyJson,
  withoutLogins,
  HOST_STARTED,
  HOST_TOOL_RESULT,
  publicAskText,
  publicErrorText,
  RESULT_UNKNOWN,
  type JsonValue,
  usesGrantModes,
} from "@silverprotocol/core";
import { ownWords, withNotShown } from "./not-shown.js";
import { questionOf, type VercelQuestionTools } from "./question.js";

/** A user's message as `streamText` takes it.
 * @beta
 */
export interface VercelUserMessage {
  role: "user";
  content: ({ type: "text"; text: string } | { type: "file"; data: string; mediaType: string; filename?: string } | VercelUploadedFile)[];
}

/** A file that the provider has already, see `uploadedFile` of {@link VercelInputSetup}. `data` is `{ type: "reference", reference }`,
 *  as ai 7 takes it. It has no type here, because the types of ai 6 don't know the form and wouldn't take the message.
 * @beta
 */
export interface VercelUploadedFile {
  type: "file";
  data: any;
  mediaType: string;
  filename?: string;
}

/** What a call gave, as the AI SDK's messages hold it.
 * @beta
 */
export type VercelToolOutput = { type: "text"; value: string } | { type: "json"; value: JsonValue } | { type: "error-text"; value: string } | { type: "content"; value: ({ type: "text"; text: string } | VercelToolFile)[] } | { type: "execution-denied"; reason?: string };

/** A file in a tool's result: the first form for ai 7, the other two for ai 6.
 * @beta
 */
export type VercelToolFile = { type: "file"; data: { type: "data"; data: string }; mediaType: string; filename?: string } | { type: "file-data"; data: string; mediaType: string; filename?: string } | { type: "image-data"; data: string; mediaType: string };

/** The one message that settles a pause.
 * @beta
 */
export interface VercelToolMessage {
  role: "tool";
  content: ({ type: "tool-approval-response"; approvalId: string; approved: boolean; reason?: string; providerExecuted?: boolean } | { type: "tool-result"; toolCallId: string; toolName: string; output: VercelToolOutput })[];
}

/** A pause: the AI SDK's messages that your server stored, the reply that asked among them. Never a client's.
 * @beta
 */
export interface VercelPause<Message = unknown> {
  messages: readonly Message[];
}

/** How a run goes on after a pause.
 * @beta
 */
export interface VercelStep<Message = unknown> {
  /** For `streamText({ messages })`: the stored messages, with what was edited, and the answers. */
  messages: (Message | VercelToolMessage)[];
  /** New messages of the user. Give each to `steer()` of a new steering object before the run starts. */
  steer: VercelUserMessage[];
}

/** Settings as `streamText` takes them.
 * @beta
 */
export interface VercelSettings<Model = unknown> {
  model?: Model;
  temperature?: number;
  topP?: number;
  maxOutputTokens?: number;
  stopSequences?: string[];
  toolChoice?: "auto" | "none" | "required" | { type: "tool"; toolName: string };
  reasoning?: VercelReasoning;
}

const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
/** @beta */
export type VercelReasoning = (typeof EFFORTS)[number];

/** What the app decides, not the sender.
 * @beta
 */
export interface VercelInputSetup<Model = unknown> {
  /** The names of your tools without `execute`, and no others: only their results are taken from a client. A yes to such a
   *  call is refused, also where the tool asks for an approval: its result, or a no, settles it. */
  clientTools?: readonly string[];
  /**
   * Your tools without `execute` that ask the person something, as the normalizer has them. The answer to such a question
   * becomes the tool's result. It isn't checked against the question's `schema`: a sender can write anything there, and the
   * model reads it as what the tool gave. Give the tool no `needsApproval`: a yes to it is refused.
   */
  questionTools?: VercelQuestionTools;
  /**
   * Whether a link to a picture or file in a message may go to the model. The provider opens it, or your own server does,
   * where the SDK finds that the provider takes no such link. Without this function every link is left out. A link in the
   * result of a client's tool always is.
   */
  allowLink?: (url: string) => boolean;
  /**
   * The file that a sender names by an id, as the AI SDK takes one that was uploaded before: the providers' names, each with
   * its own id for the file. `uploadFile` of ai 7 gives this as `providerReference`.
   *
   * **It isn't told who sent the message.** So make a converter with it for each request, once you know the person, and let it
   * look only among that person's files: any id of your account would otherwise open its file to every sender. Load them
   * before; it can't be `async`, and a promise counts as undefined. Give undefined for any other id, and for a file that the
   * run's provider doesn't have. Without this function every file id is left out. Leave it out with ai 6, which can't send
   * such a file.
   */
  uploadedFile?: (fileId: string) => Readonly<Record<string, string>> | undefined;
  /**
   * The model gets the pictures and files in the result of a client's tool: `"file"` with ai 7, `"file-data"` with ai 6. The
   * wrong one fails the run or gives a warning. Without it they are left out and named. Not every provider takes a file in a
   * result: some write it into the request as text, which can be very long.
   */
  resultFiles?: "file" | "file-data";
  /**
   * What the tool's own schema makes of changed arguments, or undefined if they don't fit or this person may not ask for
   * them. A call runs with changed arguments only if the schema leaves them as they are: what the person wrote is what
   * runs. Without this function, an answer that changes arguments is refused. Not `async`: a promise counts as undefined.
   */
  checkEdit?: (toolName: string, input: JsonValue) => unknown;
  /**
   * Your app gives `streamText` an `experimental_toolApprovalSecret`. The signature covers the original arguments, so the SDK
   * takes no others: with `true`, `support.editedInput` is false, every answer that changes arguments is refused, and `checkEdit`
   * isn't asked. This only says how your app is set up, and protects nothing by itself: a signed request is refused other
   * arguments also without it.
   */
  signedApprovals?: boolean;
  /**
   * Your normalizer has the option `grantModes`. A yes then needs the stored questions, as `host.asks` of `answers()`.
   *
   * **`granted` names no MCP server here,** although your function was asked with it: the SDK's stored messages don't have it.
   * A name is one tool only within a run. Look its server up in the `tools` of the run in which the person said yes, and
   * store both: by the name alone, a rule can reach another tool in a later run.
   */
  grantModes?: boolean;
  /** You pass the messages in `steer` on, see {@link VercelStep}. It needs ai 7.0.154 or later. Without it, a message beside answers is refused. */
  steering?: boolean;
  /** The model that a sender may choose by this name, or undefined. Without it, a sender can't choose one. */
  model?: (name: string) => Model | undefined;
  /** Whether a sender may set how hard the model thinks. `streamText` takes `reasoning` with ai 7 and later. */
  reasoning?: boolean;
  /** Whether a sender may set the temperature. */
  temperature?: boolean;
  /** Whether a sender may set `topP`. */
  topP?: boolean;
  /** The most output tokens that a sender may ask for in one reply. A higher number is left out. */
  maxTokens?: number;
  /** Whether a sender may name texts at which the model stops. */
  stopSequences?: boolean;
  /** Whether a sender may say that the model calls no tool, decides itself, or has to call one of its choice. */
  toolChoice?: boolean;
  /** The tools that a sender may name, so that the model has to call that one. Left out: none, also with `toolChoice: true`. */
  toolChoiceNames?: readonly string[];
}

/** What {@link createVercelInput} gives.
 * @beta
 */
export interface VercelInput<Model = unknown> extends AgInputConverter<VercelUserMessage, VercelSettings<Model>, VercelPause, VercelStep, VercelStop, VercelPause> {
  /** Save `native.messages` in place of your stored ones. */
  askAgain<Message>(pause: VercelPause<Message>, keys: readonly string[]): AgConverted<VercelPause<Message>>;
  answers<Message>(pause: VercelPause<Message>, given: readonly AgGiven[], host: AgHostWord<VercelToolOutput>): AgConverted<VercelStep<Message>>;
  /**
   * Ends a pause without a run, after a stop or when the app gives it up. Save `native.messages` in place of your stored
   * ones, and give `report` to a normalizer: the cards then don't wait any more. No model is asked and no tool runs. A
   * question that the host says nothing about counts as refused.
   */
  close<Message>(pause: VercelPause<Message>, host: AgHostWord<VercelToolOutput>): AgConverted<VercelPause<Message | VercelToolMessage>>;
}

/** @beta */
export interface VercelStop {
  /** Abort the controller whose signal `streamText` got under this name. */
  abort: "abortSignal";
}

/** On a stored request that was asked again: the id that the SDK's signature covers. The request itself has our new id, so the
 *  SDK refuses the old yes. {@link createVercelInput}'s `answers()` puts it back, together with the new yes. */
const OWN_ID = "agjson/approvalId";
/** On a stored request: a person had changed the call's arguments, and the card still shows the model's. */
const EDITED = "agjson/edited";
/** On a request that asks again: the words of the question, which begin with why. */
const MESSAGE = "agjson/message";
/** What `askAgain()` reports: a turn that asks these questions, without a run. The normalizer of this package reads it. */
export const ASKS_AGAIN = "agjson/asks-again";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const partsOf = (message: unknown): Rec[] => (isRec(message) && Array.isArray(message["content"]) ? message["content"].filter(isRec) : []);
const roleOf = (message: unknown): unknown => (isRec(message) ? message["role"] : undefined);
/** Whether two JSON values say the same. The order of an object's members says nothing. */
export const isSame = (a: unknown, b: unknown): boolean => {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => isSame(v, b[i]));
  if (!isRec(a) || !isRec(b)) return Object.is(a, b);
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && isSame(a[k], b[k]));
};
const parsed = (v: string): unknown => {
  try {
    return JSON.parse(v);
  } catch {
    return undefined;
  }
};
const text = (v: unknown): string => (typeof v === "string" ? v : "");

const SAY = {
  started: `${RESULT_UNKNOWN} It was not run again. Check before you call the tool again.`,
  unclear: "This call was not run, because its id was not unique. Call the tool again.",
  denied: "The call was refused.",
} as const;

const WHY = {
  block: "A user's message can't have this kind of block.",
  source: "Only a file's bytes are taken, as base64: your server would fetch a link that the sender chose.",
  link: "The app doesn't allow this link.",
  linkType: "A link to a file needs its media type.",
  fileId: "This package takes no file by its id: send the file's bytes, as base64.",
  noUpload: "The app doesn't allow this file id: send the file's bytes, as base64.",
  uploadType: "A file by its id needs its media type.",
  empty: "Nothing of this message can be sent.",
  metadata: "The AI SDK's messages have no place for it.",
  yesReason: "The model doesn't see a reason on a yes.",
  cancelled: "Nobody said no: the question was dismissed.",
  noReply: "A refused call takes no reply.",
  app: "The app sets this itself.",
  model: "The app doesn't offer this model.",
  setting: "The AI SDK has no such setting, or this setup doesn't use it.",
  closed: "The app doesn't let a sender set this, or not so high.",
  result: "A result of a client's tool has no place for it.",
  resultBlock: "A tool's result can't have this kind of block.",
  resultData: "The data of a tool's result goes into its `structuredContent`.",
  resultFile: "The setup doesn't say that the model gets the files of a result.",
  failedFile: "A failed or refused call has only text for the model.",
} as const;

/** One call that waits, with where it stands. */
interface Waiting {
  open: AgPendingAsk;
  toolName: string;
  at: { message: number; part: number };
  /** The request, if the call waits for a yes. */
  request?: { message: number; part: number; signed: boolean };
  approvalId?: string;
  /** The SDK's own id of a signed request that was asked again, see {@link OWN_ID}. */
  ownId?: string;
  byProvider: boolean;
  /** The answer that stands in the messages already: a run started with it and was cut short. A tool with a yes may have run. */
  answered?: { approved: boolean; reason?: string };
  /** The call asks the person something, and the answer is its result. */
  isQuestion: boolean;
  /** Of the arguments that a person changed, something is taken out of the question. */
  isCut: boolean;
  /** What the tool gets, as the messages hold it. */
  input: unknown;
  /** Another call of this reply has the same id and its result. */
  twinDone: boolean;
  /** Something else than results stands behind the reply that made the call: a message of the person, or a later reply. */
  isOld: boolean;
}

/**
 * Every call without a result. An id can come again in a later reply, so a result settles the newest call before it that
 * has the id and no result yet.
 */
const modelsInput = (input: unknown): { input?: JsonValue } => {
  try {
    return input === undefined ? {} : { input: copyJson(input as JsonValue) };
  } catch {
    return {}; // no JSON, so nothing that a server could show
  }
};
function readWaiting(messages: readonly unknown[], { clientTools = [], questionTools }: Pick<VercelInputSetup, "clientTools" | "questionTools">): Waiting[] {
  type Call = { id: string; toolName: string; at: Waiting["at"]; byProvider: boolean; done: boolean; input: unknown; request?: Waiting["request"]; approvalId?: string; ownId?: string; edited?: JsonValue; message?: string; reason?: string };
  const calls: Call[] = [];
  const answered = new Map<string, NonNullable<Waiting["answered"]> & { message: number }>();
  const lastReply = messages.map(roleOf).lastIndexOf("assistant");
  const lastOther = messages.map((message) => roleOf(message) !== "tool").lastIndexOf(true);
  const settle = (part: Rec): void => {
    const call = calls.filter((c) => !c.done && c.id === text(part["toolCallId"]) && c.toolName === text(part["toolName"])).at(-1);
    if (call !== undefined) call.done = true;
  };
  messages.forEach((message, m) => {
    const parts = partsOf(message);
    if (roleOf(message) === "tool") {
      for (const part of parts) {
        if (part["type"] === "tool-result") settle(part);
        else if (part["type"] === "tool-approval-response") answered.set(text(part["approvalId"]), { approved: part["approved"] === true, ...(typeof part["reason"] === "string" ? { reason: part["reason"] } : {}), message: m });
      }
      return;
    }
    if (roleOf(message) !== "assistant") return;
    parts.forEach((part, p) => {
      if (part["type"] === "tool-call") calls.push({ id: text(part["toolCallId"]), toolName: text(part["toolName"]), at: { message: m, part: p }, byProvider: part["providerExecuted"] === true, done: false, input: part["input"] });
    });
    for (const part of parts) if (part["type"] === "tool-result") settle(part);
  });
  // A request names its call by the id only. Where two calls of the reply have it, the one without a result is meant.
  messages.forEach((message, m) => {
    if (roleOf(message) !== "assistant") return;
    partsOf(message).forEach((part, p) => {
      if (part["type"] !== "tool-approval-request") return;
      const named = calls.filter((c) => c.at.message === m && c.id === text(part["toolCallId"]) && c.request === undefined);
      const call = named.find((c) => !c.done) ?? named[0];
      if (call === undefined) return;
      call.request = { message: m, part: p, signed: part["signature"] !== undefined };
      call.approvalId = text(part["approvalId"]);
      if (typeof part[OWN_ID] === "string") call.ownId = part[OWN_ID];
      if (part[EDITED] === true) call.edited = partsOf(message)[call.at.part]?.["input"] as JsonValue;
      if (typeof part["reason"] === "string") call.reason = part["reason"];
      if (typeof part[MESSAGE] === "string") call.message = part[MESSAGE];
    });
  });
  const answerOf = (call: Call) => (call.approvalId !== undefined ? answered.get(call.approvalId) : undefined);
  // A provider gives its result under another id, so a reply after the answer has to do. A call of the app's own stays open
  // until it has its result: a person can have written on after the yes.
  const waiting = calls.filter((call) => !call.done && !(call.byProvider && (call.request === undefined || (answerOf(call)?.message ?? Infinity) < lastReply)));
  // Two calls of one reply with one id: no request of that reply gets a yes.
  const unclear = new Set(waiting.map((call) => call.at.message).filter((m) => {
    const ids = calls.filter((call) => call.at.message === m).map((call) => call.id);
    return ids.includes("") || new Set(ids).size < ids.length;
  }));
  // A key is made from ids, so it names the same question after a restart, also when older messages have gone.
  const keys = new Map<string, number>();
  return waiting.map((call) => {
    const { id: toolCallId, approvalId, ownId, edited, request, reason } = call;
    const written = edited !== undefined ? JSON.stringify(edited) : undefined;
    const message = call.message ?? written;
    const isCut = written !== undefined && publicAskText(written) !== written; // then the question doesn't show all that runs
    const before = answerOf(call);
    const name = approvalId !== undefined ? `approval ${approvalId}` : `call ${toolCallId}`;
    // The SDK can't go on with a yes for a tool without `execute`: only the client's result, or a no, settles such a call. A yes
    // that an earlier version let through has run nothing.
    const isClients = !call.byProvider && clientTools.includes(call.toolName);
    const nth = (keys.get(name) ?? 0) + 1;
    keys.set(name, nth);
    const question = request === undefined && !call.byProvider ? questionOf(questionTools, call.toolName, toolCallId, call.input) : undefined;
    const ask = withNotShown(question ?? {
      askId: approvalId ?? toolCallId,
      kind: approvalId !== undefined ? ("approval" as const) : ("form" as const),
      toolCallId,
      ...(message !== undefined ? { message: publicAskText(message) } : {}),
      ...(reason !== undefined ? { reason: publicAskText(reason) } : {}),
      ...(call.byProvider ? { metadata: { "vercel/providerExecuted": true } } : {}),
    }, edited === undefined ? call.input : undefined, call.byProvider, isClients, isCut); // changed arguments stand in the message
    return {
      open: {
        ask,
        key: nth === 1 ? name : `${name} (${nth})`,
        ...(call.toolName !== "" ? { toolCall: { name: call.toolName, ...(edited === undefined ? modelsInput(call.input) : {}) } } : {}),
        ...(isClients && question === undefined ? { runBy: "client" as const } : {}),
        ...(unclear.has(call.at.message) ? { unclear: true as const } : {}),
        ...(before?.approved === true && !isClients ? { mayHaveRun: true as const } : {}),
      },
      toolName: call.toolName,
      isQuestion: question !== undefined,
      input: edited === undefined ? call.input : undefined,
      isCut,
      at: call.at,
      byProvider: call.byProvider,
      isOld: call.at.message < lastOther,
      twinDone: calls.some((other) => other.done && other.id === toolCallId && other.at.message === call.at.message),
      ...(before !== undefined ? { answered: { approved: before.approved, ...(before.reason !== undefined ? { reason: before.reason } : {}) } } : {}),
      ...(request !== undefined ? { request } : {}),
      ...(approvalId !== undefined ? { approvalId } : {}),
      ...(ownId !== undefined ? { ownId } : {}),
    };
  });
}

/** A block's file that is a link, if the app allows this one, or why it stays out. An address with a name or password in it, also
 *  in another address that it holds, or one of another kind than `http:` and `https:`, is none. The SDK needs a media type, and takes `image/*`. */
function linkOf(block: { [k: string]: unknown }, setup: VercelInputSetup): { data: string; mediaType: string; filename?: string } | string | undefined {
  const { type, url, mediaType } = isRec(block["source"]) ? block["source"] : {};
  if (type !== "url" || typeof url !== "string") return undefined;
  let address: string | undefined;
  try {
    const { protocol, username, password, href } = new URL(url);
    // The app is asked about the address as it is opened, in its plain form, and that one goes on.
    if (/^https?:$/.test(protocol) && username === "" && password === "" && withoutLogins(href) === href && setup.allowLink !== undefined && notAPromise<unknown>(setup.allowLink(href)) === true) address = href;
  } catch {
    // no address, or a function that throws: no
  }
  if (address === undefined) return WHY.link;
  const media = text(mediaType) || (block["type"] === "image" ? "image/*" : "");
  return media === "" ? WHY.linkType : { data: address, mediaType: media, ...nameOf(block) };
}

/** A block's file that the provider has already, if the app knows it for this person, or why it stays out. Only what the app gives goes on, never the sender's id. */
function uploadOf(block: { [k: string]: unknown }, setup: VercelInputSetup): VercelUploadedFile | string | undefined {
  const { type, fileId, mediaType } = isRec(block["source"]) ? block["source"] : {};
  if (type !== "file" || typeof fileId !== "string" || setup.uploadedFile === undefined) return undefined;
  let reference: Record<string, string> = {};
  try {
    const known = notAPromise<unknown>(setup.uploadedFile(fileId));
    if (isRec(known)) reference = Object.fromEntries(Object.entries(known).filter((one): one is [string, string] => typeof one[1] === "string" && one[1] !== ""));
  } catch {
    // a function that throws: no
  }
  if (Object.keys(reference).length === 0) return WHY.noUpload;
  const media = text(mediaType) || (block["type"] === "image" ? "image/*" : "");
  return media === "" ? WHY.uploadType : { type: "file", data: { type: "reference", reference }, mediaType: media, ...nameOf(block) };
}

/** The user's messages: texts, files with their bytes, and the links and uploaded files that the app allows. Never an id, a role or metadata of the sender's. */
function readUsers(messages: readonly unknown[], at: AgInputPath, refused: AgInputRefused[], notApplied: AgInputLeftOut[], setup: VercelInputSetup): { native: VercelUserMessage[]; ids: { id: string }[] } {
  const native: VercelUserMessage[] = [];
  const ids: { id: string }[] = [];
  messages.forEach((message, i) => {
    const path = [...at, i];
    if (!isRec(message) || !Array.isArray(message["content"])) return void refused.push({ path, code: "malformed" });
    if (message["role"] !== "user") return void refused.push({ path: [...path, "role"], code: "role" });
    if (message["metadata"] !== undefined) notApplied.push({ path: [...path, "metadata"], reason: WHY.metadata });
    const content: VercelUserMessage["content"] = [];
    message["content"].forEach((block: unknown, j) => {
      const b = isRec(block) ? block : {};
      if (b["type"] === "text" && typeof b["text"] === "string") return void content.push({ type: "text", text: b["text"] });
      const leaveOut = (reason: string): void => void notApplied.push({ path: [...path, "content", j], reason });
      if (!["image", "audio", "file", "document"].includes(text(b["type"]))) return leaveOut(WHY.block);
      const file = fileOf(b) ?? linkOf(b, setup) ?? uploadOf(b, setup);
      if (file === undefined) return leaveOut(whyNoFile(b));
      if (typeof file === "string") return leaveOut(file);
      content.push({ type: "file" as const, ...file });
    });
    if (content.length === 0) return void notApplied.push({ path, reason: WHY.empty });
    native.push({ role: "user", content });
    if (typeof message["id"] === "string") ids.push({ id: message["id"] });
  });
  return { native, ids };
}

/** What becomes of one waiting call. */
type Plan = { yes: true; edited?: { input: JsonValue } } | { yes: false; reason?: string; started?: true } | { output: VercelToolOutput; started?: true; card?: { [k: string]: JsonValue } };

interface Read {
  plans: Map<Waiting, Plan>;
  missing: readonly AgPendingAsk[];
  incomplete: boolean;
  refused: AgInputRefused[];
  notApplied: AgInputLeftOut[];
  steer: VercelUserMessage[];
  granted: readonly AgGranted[];
}

/** What a function of the app gave. One that is `async` by mistake gives nothing, and its failure must not end the process. */
function notAPromise<T>(given: T): T | undefined {
  if (!isRec(given) || typeof given["then"] !== "function") return given;
  Promise.resolve(given).catch(() => {});
  return undefined;
}

/** A piece of a result as a block of the card. */
function blockOf(one: { type: "text"; text: string } | VercelToolFile): JsonValue {
  if (one.type === "text") return { type: "text", text: one.text };
  const kind = one.mediaType.startsWith("image/") ? "image" : one.mediaType.startsWith("audio/") ? "audio" : "file";
  return { type: kind, source: { type: "base64", mediaType: one.mediaType, data: one.type === "file" ? one.data.data : one.data }, ...(kind === "file" && "filename" in one && one.filename !== undefined ? { filename: one.filename } : {}) };
}

const nameOf = (block: { [k: string]: unknown }): { filename?: string } => {
  const filename = text(block["filename"]) || (block["type"] === "document" ? text(block["title"]) : "");
  return filename !== "" ? { filename } : {};
};
const whyNoFile = (block: { [k: string]: unknown }): string => (isRec(block["source"]) && block["source"]["type"] === "file" ? WHY.fileId : WHY.source);
/** A block's file as the SDK takes one: its bytes, in base64. The SDK reads a string that looks like an address as one, and
 *  fetches it. Base64 never does. */
function fileOf(block: { [k: string]: unknown }): { data: string; mediaType: string; filename?: string } | undefined {
  if (!["image", "audio", "file", "document"].includes(text(block["type"]))) return undefined;
  const { type, data, mediaType } = isRec(block["source"]) ? block["source"] : {};
  if (type !== "base64" || typeof data !== "string" || typeof mediaType !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return undefined;
  return { data, mediaType, ...nameOf(block) };
}

/** The result of a call that a client ran: `output` for the model, `card` for the clients. Text and data reach both, a file the
 *  model only if the app says in which form. */
function clientPlan({ result, path }: Extract<AgSettledBy, { by: "result" }>, setup: VercelInputSetup, notApplied: AgInputLeftOut[]): Plan {
  const isDenied = result.outcome === "denied";
  const isError = result.outcome === "error" || result.isError === true;
  const shown: AgInputToolResult["content"] = [];
  const files: VercelToolFile[] = [];
  result.content.forEach((block, i) => {
    if (block.type === "text") return void shown.push({ type: "text", text: block.text });
    const leaveOut = (reason: string): void => void notApplied.push({ path: [...path, "content", i], reason });
    const file = fileOf(block);
    if (file === undefined) return leaveOut(["image", "audio", "file", "document"].includes(block.type) ? whyNoFile(block) : block.type === "data" ? WHY.resultData : WHY.resultBlock);
    if (!isDenied) shown.push(block);
    if (isDenied || isError) return leaveOut(WHY.failedFile);
    if (setup.resultFiles === undefined) return leaveOut(WHY.resultFile);
    const { data, mediaType, filename } = file;
    files.push(setup.resultFiles === "file"
      ? { type: "file", data: { type: "data", data }, mediaType, ...(filename !== undefined ? { filename } : {}) }
      : mediaType.startsWith("image/") ? { type: "image-data", data, mediaType } : { type: "file-data", ...file });
  });
  const texts = shown.flatMap((block) => (block.type === "text" ? [block.text] : []));
  for (const member of ["uiData", "sideData", "providerMetadata", "toolMetadata", "pendingInput", "_meta"] as const) if (result[member] !== undefined) notApplied.push({ path: [...path, member], reason: WHY.result });
  const data = result.structuredContent;
  if (isDenied) {
    if (data !== undefined) notApplied.push({ path: [...path, "structuredContent"], reason: WHY.noReply });
    const reason = texts.join("\n");
    return { output: { type: "execution-denied", ...(reason !== "" ? { reason } : {}) } };
  }
  const said = [...(isError && result.errorText !== undefined && !texts.includes(result.errorText) ? [result.errorText] : []), ...texts].filter((t) => t !== "");
  const card = { content: shown, ...(data !== undefined ? { structuredContent: data } : {}), ...(isError ? { outcome: "error", ...(result.errorText !== undefined ? { errorText: result.errorText } : {}) } : {}) } as { [k: string]: JsonValue };
  // A server often repeats its data as text; the model needs it once.
  const words = data === undefined ? said : said.filter((t) => !isSame(parsed(t), data));
  const all = [...words, ...(data !== undefined ? [JSON.stringify(data)] : [])];
  if (isError) return { output: { type: "error-text", value: all.join("\n") }, card };
  if (files.length === 0 && data === undefined) return { output: { type: "text", value: words.join("\n") }, card };
  if (files.length === 0 && words.length === 0) return { output: { type: "json", value: data! }, card };
  return { output: { type: "content", value: [...all.map((t) => ({ type: "text" as const, text: t })), ...files] }, card };
}

/** Reads everything that was given against what waits. Changes nothing. */
/** For {@link checkAnswerSet}. The SDK's stored messages name no MCP server. */
const modesOf = (waiting: readonly Waiting[], setup: VercelInputSetup) =>
  usesGrantModes(setup) ? { toolOf: (one: AgPendingAsk) => { const call = waiting.find(({ open }) => open === one); return call === undefined ? undefined : { name: call.toolName }; } } : undefined;

function readSet(waiting: readonly Waiting[], given: readonly AgGiven[], host: AgHostWord<VercelToolOutput>, setup: VercelInputSetup): Read {
  const { settled, refused: r, notApplied: n, granted } = checkAnswerSet(waiting.map(({ open }) => open), given, host, modesOf(waiting, setup));
  const refused = [...r];
  const notApplied = [...n];
  let incomplete = false;
  const plans = new Map<Waiting, Plan>();
  for (const call of waiting) {
    const by = settled.get(call.open.key);
    if (call.answered?.approved === false && (by === undefined || by.by === "answer" || by.by === "result" || by.by === "unclear")) {
      if (by !== undefined && by.by !== "unclear") refused.push({ path: by.path, code: "not-open" });
      plans.set(call, { yes: false, ...(call.answered.reason !== undefined ? { reason: call.answered.reason } : {}) }); // its no still holds
      continue;
    }
    if (by === undefined) {
      incomplete = true;
      continue;
    }
    const plan = planOf(call, by, setup, refused, notApplied);
    if (plan !== undefined) plans.set(call, plan);
  }
  const steer: VercelUserMessage[] = [];
  (Array.isArray(given) ? given : []).forEach((input: unknown, g) => {
    const messages = isRec(input) ? input["messages"] : undefined;
    if (messages === undefined || (Array.isArray(messages) && messages.length === 0)) return;
    if (!Array.isArray(messages)) return void refused.push({ path: [g, "messages"], code: "malformed" });
    if (setup.steering !== true) return void refused.push({ path: [g, "messages"], code: "message-beside-answers" });
    steer.push(...readUsers(messages, [g, "messages"], refused, notApplied, setup).native);
  });
  // A question whose answer was refused has none yet.
  // An app can give this list to a client, and the model's arguments are for the server: `openAsks()` has them.
  const missing = waiting.filter((call) => !plans.has(call)).map(({ open }): AgPendingAsk => {
    const { toolCall: _, ...forAll } = open as typeof open & { toolCall?: unknown };
    return forAll;
  });
  return { plans, missing, incomplete, refused, notApplied, steer, granted };
}

function planOf(call: Waiting, by: AgSettledBy<VercelToolOutput>, setup: VercelInputSetup, refused: AgInputRefused[], notApplied: AgInputLeftOut[]): Plan | undefined {
  // A result for a call of the provider's would reach it without the call, so such a call gets a yes or a no only.
  if (by.by === "finished") return call.byProvider ? { yes: false } : { output: by.outcome };
  if (by.by === "started") return call.byProvider ? { yes: false, reason: SAY.started, started: true } : { output: { type: "error-text", value: SAY.started }, started: true };
  // A result for each call whose id is shared: of two answers for one id, ai 7.1 gives the model only one.
  const shared = call.open.unclear === true && !call.byProvider;
  if (by.by === "denied") return shared ? { output: { type: "execution-denied" } } : { yes: false };
  if (by.by === "unclear") return call.byProvider ? { yes: false, reason: SAY.unclear } : { output: { type: "execution-denied", reason: SAY.unclear } };
  if (by.by === "result") return clientPlan(by, setup, notApplied);
  const { status, reply, reason, grantModeId } = by.answer;
  if (status !== "resolved") {
    if (reply !== undefined) notApplied.push({ path: [...by.path, "reply"], reason: WHY.noReply });
    if (status === "cancelled" && reason !== undefined) notApplied.push({ path: [...by.path, "reason"], reason: WHY.cancelled });
    return { yes: false, ...(status === "declined" && reason !== undefined && reason !== "" ? { reason } : {}) };
  }
  if (call.isQuestion) return replyPlan(call, by, notApplied, refused);
  if (call.request === undefined || (setup.questionTools !== undefined && !call.byProvider && Object.hasOwn(setup.questionTools, call.toolName))) return void refused.push({ path: [...by.path, "status"], code: "reply-not-applicable" }); // nobody asked for a yes: this call lacks its result
  // The SDK would run it, and put its result behind the message that stands there. Then the run can fail, and the tool ran.
  if (call.isOld && !call.byProvider) return void refused.push({ path: by.path, code: "not-offered" });
  if (grantModeId !== undefined && !usesGrantModes(setup)) return void refused.push({ path: [...by.path, "grantModeId"], code: "not-offered" });
  if (reason !== undefined) notApplied.push({ path: [...by.path, "reason"], reason: WHY.yesReason });
  if (reply === undefined) return { yes: true };
  let fits = false;
  try {
    // A signed request covers its arguments, and a provider runs its own copy of a call.
    fits = !call.request.signed && !call.byProvider && setup.signedApprovals !== true && setup.checkEdit !== undefined && isSame(notAPromise(setup.checkEdit(call.toolName, copyJson(reply))), reply);
  } catch {
    // a check that throws says no
  }
  if (!fits) return void refused.push({ path: [...by.path, "reply"], code: "edit-not-applicable" });
  return { yes: true, edited: { input: copyJson(reply) } };
}

/** The answer to a question of the app's own tool: a text as it is, anything else as JSON. */
function replyPlan({ open }: Waiting, { answer: { reply, reason, grantModeId }, path }: Extract<AgSettledBy, { by: "answer" }>, notApplied: AgInputLeftOut[], refused: AgInputRefused[]): Plan | undefined {
  if (grantModeId !== undefined) return void refused.push({ path: [...path, "grantModeId"], code: "not-offered" });
  if (reply === undefined || (open.ask.kind === "text" && typeof reply !== "string")) return void refused.push({ path: [...path, "reply"], code: "malformed" });
  if (reason !== undefined) notApplied.push({ path: [...path, "reason"], reason: WHY.yesReason });
  return { output: typeof reply === "string" ? { type: "text", value: reply } : { type: "json", value: copyJson(reply) } };
}

/** By place, as `message.part`: what becomes of a part of the stored messages. */
type Change = Map<string, (part: Rec) => Rec>;

/** The changed arguments, and the SDK's own ids where they had made room for ours. The arguments from before the schema, which
 *  the SDK keeps on the request and compares with the call, belong to the original and go. */
function changesOf(plans: ReadonlyMap<Waiting, Plan>): Change {
  const change: Change = new Map();
  for (const [call, plan] of plans) {
    if (!("yes" in plan) || call.request === undefined) continue;
    const at = `${call.request.message}.${call.request.part}`;
    if (call.ownId !== undefined) change.set(at, ({ [OWN_ID]: approvalId, ...request }) => ({ ...request, approvalId }));
    if (!plan.yes || plan.edited === undefined) continue;
    const { input } = plan.edited;
    change.set(`${call.at.message}.${call.at.part}`, (part) => ({ ...part, input }));
    change.set(at, ({ inputSchemaInput: _before, [MESSAGE]: _asked, ...request }) => ({ ...request, [EDITED]: true })); // never signed
  }
  return change;
}

function withChanges<Message>(messages: readonly Message[], change: Change): Message[] {
  if (change.size === 0) return [...messages];
  return messages.map((message, m) => {
    if (!isRec(message) || !Array.isArray(message["content"])) return message;
    let at = -1; // counted as partsOf() does
    const content = message["content"].map((part: unknown) => {
      if (!isRec(part)) return part;
      at += 1;
      return change.get(`${m}.${at}`)?.(part) ?? part;
    });
    return { ...message, content } as Message;
  });
}

/**
 * The yeses for tools that the provider runs, by their ids, whose tool has no result in the messages: also where a part of the
 * stopped reply was stored behind them. The result of such a tool comes under an id of its own, so it is found by the tool and
 * the same arguments, and counts for the newest yes before it. In doubt a yes has none: it must not go out again after a stop.
 * In a recorded run, OpenAI's finished call had the arguments of its request letter for letter. If a provider writes them
 * differently, a yes whose tool ran becomes a no at `close()`: look here first.
 */
function yesesWithoutResult(messages: readonly unknown[]): string[] {
  type Yes = { approvalId: string; toolName: string; input: string; message: number };
  const written = (input: unknown): string => {
    try {
      return JSON.stringify(input) ?? "";
    } catch {
      return "";
    }
  };
  const calls = new Map<string, { toolName: string; input: string }>(); // those of the provider, the newest of each id
  const asked = new Map<string, Omit<Yes, "message">>();
  let open: Yes[] = [];
  const shared = new Map<string, number>();
  messages.forEach((message, m) => {
    const parts = partsOf(message);
    if (roleOf(message) === "assistant") {
      for (const part of parts) {
        const id = text(part["toolCallId"]);
        if (part["type"] === "tool-call" && part["providerExecuted"] === true) calls.set(id, { toolName: text(part["toolName"]), input: written(part["input"]) });
        const call = calls.get(id);
        if (part["type"] === "tool-approval-request" && call !== undefined) asked.set(text(part["approvalId"]), { approvalId: text(part["approvalId"]), ...call });
        if (part["type"] !== "tool-result" || call === undefined) continue;
        const same = open.filter(({ toolName, input }) => toolName === call.toolName && input === call.input);
        const newest = same.filter(({ message: at }) => at === same.at(-1)?.message);
        const key = JSON.stringify(newest.map(({ approvalId }) => approvalId));
        shared.set(key, (shared.get(key) ?? 0) + 1);
        if ((shared.get(key) ?? 0) >= newest.length) open = open.filter((one) => !newest.includes(one));
      }
    } else if (roleOf(message) === "tool") {
      for (const part of parts) {
        const yes = part["type"] === "tool-approval-response" && part["approved"] === true ? asked.get(text(part["approvalId"])) : undefined;
        if (yes !== undefined) open.push({ ...yes, message: m });
      }
    }
  });
  return open.map(({ approvalId }) => approvalId);
}

/** A yes for a tool that the provider runs goes out with every later request. Once the pause is over it has to be a no, or the
 *  tool can still run. */
function withoutYes<Message>(messages: readonly Message[], ended: ReadonlyMap<string, string | undefined>): readonly Message[] {
  if (ended.size === 0) return messages;
  return messages.map((message) => {
    if (!isRec(message) || roleOf(message) !== "tool" || !Array.isArray(message["content"])) return message;
    return { ...message, content: message["content"].map((part: unknown) => {
      if (!isRec(part) || part["type"] !== "tool-approval-response" || !ended.has(text(part["approvalId"]))) return part;
      const reason = ended.get(text(part["approvalId"]));
      return { ...part, approved: false, ...(reason !== undefined ? { reason } : {}) };
    }) } as Message;
  });
}

/** Without the answers of calls that are answered anew: the SDK runs a tool for a yes that it finds in the last message. And
 *  with the results of calls before the last reply right behind the reply that made the call, where a provider wants them. */
function withResults<Message>(messages: readonly Message[], waiting: readonly Waiting[], old: ReadonlyMap<number, VercelToolMessage["content"]>): Message[] {
  const again = new Set(waiting.flatMap((call) => (call.answered !== undefined ? [call.approvalId] : [])));
  if (again.size === 0 && old.size === 0) return [...messages];
  return messages.flatMap((message, m) => {
    const results = old.get(m);
    const added = results !== undefined ? [{ role: "tool", content: results } as Message] : [];
    if (!isRec(message) || roleOf(message) !== "tool" || !Array.isArray(message["content"])) return [message, ...added];
    const content = message["content"].filter((part: unknown) => !(isRec(part) && part["type"] === "tool-approval-response" && again.has(text(part["approvalId"]))));
    return [...(content.length === message["content"].length ? [message] : content.length === 0 ? [] : [{ ...message, content } as Message]), ...added];
  });
}

/**
 * The converter from an AgJSON input to the AI SDK's own call:
 *
 * - `messages()` for `streamText({ messages: [...stored, ...native] })`, and for `steer()` while a run goes on;
 * - `settings()` for `streamText({ ...native })`. It holds only what the setup lets a sender choose: nothing, if it says nothing;
 * - `answers()` for a pause: one step with all answers. Start one run with it;
 * - `close()` for a pause that ends without a run.
 *
 * `answers()` throws an {@link AgInputRefusedError} while a question has no answer, because the SDK runs an approved call as
 * soon as the run starts.
 *
 * @beta
 */
export function createVercelInput<Model = unknown>(setup: VercelInputSetup<Model> = {}): VercelInput<Model> {
  usesGrantModes(setup); // throws at once for what is no switch
  const steering = setup.steering === true;
  // Closed unless the app opens it (SPEC §13): only `true` does, and only a whole number for the most tokens.
  const most = Number.isInteger(setup.maxTokens) ? (setup.maxTokens as number) : 0;
  const names = new Set(Array.isArray(setup.toolChoiceNames) ? (setup.toolChoiceNames as readonly unknown[]).filter((name) => typeof name === "string") : []);
  const maySet = { temperature: setup.temperature === true, topP: setup.topP === true, maxTokens: most > 0, stopSequences: setup.stopSequences === true, toolChoice: setup.toolChoice === true || names.size > 0 };
  const support: AgInputSupport = Object.freeze({
    kinds: Object.freeze(["start", "send", ...(steering ? ["interject"] : []), "stop"]),
    members: Object.freeze(["messages", "answers", "results", "run"]),
    settings: Object.freeze([...(setup.model !== undefined ? ["model"] : []), ...Object.entries(maySet).flatMap(([name, isOpen]) => (isOpen ? [name] : [])), ...(setup.reasoning === true ? ["reasoning"] : [])]),
    editedInput: setup.checkEdit !== undefined && setup.signedApprovals !== true,
    messageBesideAnswers: steering,
    messageEndsAsk: false,
    takesBackMessage: false,
    tellsRunning: false,
    tellsRead: steering, // the `steering-message` part, with the id that the app gave: the run took it
    messageIds: false,
  });
  return {
    support,
    messages(messages) {
      const refused: AgInputRefused[] = [];
      if (!Array.isArray(messages)) throw new AgInputRefusedError([{ path: ["messages"], code: "malformed" }]);
      const notApplied: AgInputLeftOut[] = [];
      const { native, ids } = readUsers(messages, ["messages"], refused, notApplied, setup);
      if (refused.length > 0) throw new AgInputRefusedError(refused);
      return { native, ids, notApplied, report: [] };
    },
    settings(run) {
      if (!isRec(run)) throw new AgInputRefusedError([{ path: ["run"], code: "malformed" }]);
      // Only what is read here: the app has to say the rest itself, whatever it is.
      const read = AgRunConfig.pick({ model: true, temperature: true, topP: true, maxTokens: true, stopSequences: true, toolChoice: true, reasoning: true }).safeParse(run);
      if (!read.success) throw new AgInputRefusedError(read.error.issues.map(({ path }) => ({ path: ["run", ...path.filter((at) => typeof at !== "symbol")], code: "malformed" })));
      const { model, temperature, topP, maxTokens, stopSequences, toolChoice, reasoning, ...others } = run;
      const notApplied = Object.entries(others).flatMap(([member, value]): AgInputLeftOut[] => (value === undefined ? [] : [{ path: ["run", member], reason: WHY.app }]));
      const chosen = model === undefined ? undefined : notAPromise(setup.model?.(model));
      if (model !== undefined && chosen === undefined) notApplied.push({ path: ["run", "model"], reason: WHY.model });
      const isWithin = maxTokens !== undefined && Number.isInteger(maxTokens) && maxTokens > 0 && maxTokens <= most;
      const takes = { ...maySet, maxTokens: isWithin, toolChoice: typeof toolChoice === "object" ? names.has(toolChoice.name) : setup.toolChoice === true };
      for (const [member, value] of Object.entries({ temperature, topP, maxTokens, stopSequences, toolChoice }))
        if (value !== undefined && !takes[member as keyof typeof takes]) notApplied.push({ path: ["run", member], reason: WHY.closed });
      const wanted = reasoning?.mode === "disabled" ? "none" : reasoning?.effort;
      const effort = setup.reasoning === true ? EFFORTS.find((known) => known === wanted) : undefined;
      for (const [member, value] of Object.entries(reasoning ?? {})) {
        const used = effort !== undefined && (member === "mode" || (member === "effort" && reasoning?.mode !== "disabled"));
        if (value !== undefined && !used) notApplied.push({ path: ["run", "reasoning", member], reason: WHY.setting });
      }
      return {
        native: {
          ...(chosen !== undefined ? { model: chosen } : {}),
          ...(takes.temperature && temperature !== undefined ? { temperature } : {}),
          ...(takes.topP && topP !== undefined ? { topP } : {}),
          ...(takes.maxTokens && maxTokens !== undefined ? { maxOutputTokens: maxTokens } : {}),
          ...(takes.stopSequences && stopSequences !== undefined ? { stopSequences: [...stopSequences] } : {}),
          ...(takes.toolChoice && toolChoice !== undefined ? { toolChoice: typeof toolChoice === "string" ? toolChoice : { type: "tool" as const, toolName: toolChoice.name } } : {}),
          ...(effort !== undefined ? { reasoning: effort } : {}),
        },
        notApplied,
        report: [],
      };
    },
    openAsks: (pause) => readWaiting(pause.messages, setup).filter(({ answered }) => answered?.approved !== false).map(({ open }) => open),
    check(pause, given, host): AgAnswerCheck {
      const { missing, refused, notApplied } = readSet(readWaiting(pause.messages, setup), given, host as AgHostWord<VercelToolOutput>, setup);
      return { missing, refused, notApplied };
    },
    answers<Message>(pause: VercelPause<Message>, given: readonly AgGiven[], host: AgHostWord<VercelToolOutput>): AgConverted<VercelStep<Message>> {
      const waiting = readWaiting(pause.messages, setup);
      const { plans, missing, incomplete, refused, notApplied, steer, granted } = readSet(waiting, given, host, setup);
      const all = [...refused, ...(incomplete ? [{ path: [], code: "incomplete" as const }] : [])];
      if (all.length > 0) throw new AgInputRefusedError(all, missing);
      const content: VercelToolMessage["content"] = [];
      const old = new Map<number, VercelToolMessage["content"]>();
      for (const [call, plan] of plans) {
        const reason = "yes" in plan && !plan.yes ? plan.reason : undefined;
        const isYes = "yes" in plan && plan.yes;
        // The SDK answers a no at the end of the messages, and that is too late for an old call.
        if (isYes || (!("output" in plan) && call.approvalId !== undefined && (call.byProvider || !call.isOld))) content.push({ type: "tool-approval-response", approvalId: call.ownId ?? call.approvalId ?? "", approved: isYes, ...(reason !== undefined ? { reason } : {}), ...(call.byProvider ? { providerExecuted: true } : {}) }); // without the mark, the SDK keeps the answer from the provider
        else {
          const result = resultOf(call, pause, "output" in plan ? plan.output : { type: "execution-denied", reason: reason ?? SAY.denied });
          if (call.isOld) old.set(call.at.message, [...(old.get(call.at.message) ?? []), result]);
          else content.push(result);
        }
      }
      return { native: { messages: [...withResults(withChanges(pause.messages, changesOf(plans)), waiting, old), ...(content.length > 0 ? [{ role: "tool" as const, content }] : [])], steer }, notApplied, report: [...plans].flatMap(([call, plan]) => reportOf(call, plan)), ...(granted.length > 0 ? { granted } : {}) };
    },
    askAgain(pause, keys) {
      const waiting = readWaiting(pause.messages, setup);
      const named: unknown = keys;
      // The SDK would run an old call and put its result behind later messages: the run fails, and the tool ran. And whether a
      // call that the provider runs had started, only the provider knows.
      const refused = (Array.isArray(named) ? named : []).flatMap((key, i): AgInputRefused[] => {
        const call = waiting.find(({ open }) => open.key === key);
        return call?.open.mayHaveRun === true && (call.isOld || call.byProvider) ? [{ path: ["keys", i], code: "not-offered" }] : [];
      });
      if (refused.length > 0) throw new AgInputRefusedError(refused);
      const asks = askedAgain(waiting.filter(({ answered }) => answered?.approved !== false).map(({ open }) => ({ ...open, ask: ownWords(open.ask) })), keys, () => true, (one) => waiting.find(({ open }) => open.key === one.key)?.toolName);
      // A question that was saved and never shown comes back as it is: then nothing changes but the report.
      const again = waiting.filter(({ open }) => asks.has(open.key) && asks.get(open.key)!.askId !== open.ask.askId);
      const change: Change = new Map(again.map(({ open, request }) => {
        const { askId, message } = asks.get(open.key)!;
        return [`${request!.message}.${request!.part}`, (part) => ({ ...part, approvalId: askId, [MESSAGE]: message, ...(request!.signed ? { [OWN_ID]: part["approvalId"] } : {}) })];
      }));
      return { native: { messages: withResults(withChanges(pause.messages, change), again, new Map()) }, notApplied: [], report: [{ type: ASKS_AGAIN, asks: [...asks].map(([key, ask]) => {
        const call = waiting.find(({ open }) => open.key === key);
        return withNotShown(ask, call?.input, call?.byProvider === true, call?.open.runBy === "client", call?.isCut === true);
      }) as unknown as JsonValue }] };
    },
    close(pause, host) {
      const waiting = readWaiting(pause.messages, setup);
      const { settled, refused } = checkAnswerSet(waiting.map(({ open }) => open), [], host, modesOf(waiting, setup));
      if (refused.length > 0) throw new AgInputRefusedError(refused);
      const report: JsonValue[] = [];
      const old = new Map<number, VercelToolMessage["content"]>();
      const ended = new Map<string, string | undefined>(yesesWithoutResult(pause.messages).map((approvalId) => [approvalId, SAY.started])); // the provider would get them again
      const content = waiting.flatMap((call) => {
        const by = settled.get(call.open.key);
        const mayHaveRun = by?.by === "started" || (by === undefined && call.open.mayHaveRun === true);
        const output: VercelToolOutput = by?.by === "finished" ? by.outcome : mayHaveRun ? { type: "error-text", value: SAY.started } : { type: "execution-denied" };
        report.push(...reportOf(call, mayHaveRun ? { output, started: true } : { output }));
        if (call.byProvider) {
          if (by?.by === "finished" && ended.has(call.approvalId ?? "")) ended.set(call.approvalId ?? "", undefined);
          return []; // a result would reach the provider without the call
        }
        const result = resultOf(call, pause, output);
        if (!call.isOld) return [result];
        old.set(call.at.message, [...(old.get(call.at.message) ?? []), result]); // a person has written on since
        return [];
      });
      return { native: { messages: [...withResults(withoutYes(pause.messages, ended), [], old), ...(content.length > 0 ? [{ role: "tool" as const, content }] : [])] }, notApplied: [], report };
    },
    stop: () => ({ native: { abort: "abortSignal" }, notApplied: [], report: [] }),
  };
}

/**
 * What the next run's stream will not say of this call: a result that stands in the messages already is in no part of it,
 * so its card would stay empty. The SDK's own parts, but for a call that may have run.
 */
function reportOf(call: Waiting, plan: Plan): JsonValue[] {
  const toolCallId = call.open.ask.toolCallId ?? "";
  if (toolCallId === "" || call.twinDone) return []; // the card has the other call's result
  if ("started" in plan) return [{ type: HOST_STARTED, toolCallId }];
  const about = { toolCallId, toolName: call.toolName };
  // The SDK's own part has no reason in it. With one, the card gets ours, and the SDK's then says nothing more.
  const refused = (reason: string | undefined): JsonValue => (reason === undefined || reason === "" ? { type: "tool-output-denied", ...about } : { type: HOST_TOOL_RESULT, result: { toolCallId, outcome: "denied", content: [{ type: "text", text: publicErrorText(reason) }] } });
  if (!("output" in plan)) return !plan.yes && !call.byProvider && (plan.reason !== undefined || call.request === undefined || call.isOld) ? [refused(plan.reason)] : [];
  const { output } = plan;
  const files = output.type === "content" ? output.value.flatMap((one) => (one.type === "text" ? [] : [one])) : [];
  // What the app saved can hold files, too.
  const card = plan.card ?? (output.type === "content" && files.length > 0 ? { content: output.value.map(blockOf) } : undefined);
  if (card !== undefined) return [{ type: HOST_TOOL_RESULT, result: { toolCallId, ...card } }];
  if (output.type === "execution-denied") return [refused(output.reason)];
  return [output.type === "error-text" ? { type: "tool-error", ...about, error: output.value } : { type: "tool-result", ...about, output: output.type === "content" ? output.value.flatMap((one) => (one.type === "text" ? [one.text] : [])).join("\n") : output.value }];
}

/** A result for this call, under the id that the stored call has. */
function resultOf(call: Waiting, pause: VercelPause, output: VercelToolOutput): VercelToolMessage["content"][number] {
  const stored = partsOf(pause.messages[call.at.message])[call.at.part];
  return { type: "tool-result", toolCallId: text(stored?.["toolCallId"]), toolName: call.toolName, output };
}
