// The part of a receiver's check that needs no record: `require`, the form of an input, and what will not be applied.
import { AgHitlAnswer, AgInputToolResult, AgMessage } from "@silverprotocol/core";
import { NAMES, type Faults } from "./names.js";

export type Path = (string | number)[];
export type Json = Record<string, unknown>;

export interface Rejection {
  class: "malformed" | "unknown-value" | "not-implemented" | "not-open" | "id-reused" | typeof NAMES.notNow;
  path?: Path;
  entries?: string[];
}

export type Answer = ReturnType<typeof AgHitlAnswer.parse>;
export type Message = ReturnType<typeof AgMessage.parse>;
export type Result = ReturnType<typeof AgInputToolResult.parse>;

/** An input after the check. */
export interface Input {
  kind: "start" | "send" | "interject" | "stop";
  threadId: string;
  inputId?: string;
  forInputId?: string;
  intoInputId?: string;
  messages?: Message[];
  answers?: Answer[];
  results?: Result[];
  run?: Json;
  target?: { type: "thread" } | { type: "inputs"; inputIds: string[] };
  turnId?: string;
  /** It came in the earlier revision: its answers name no input, and it has no id of its own. */
  earlier?: true;
}

export interface Abilities {
  /** The members this host applies when `require` names them. */
  implemented: string[];
  /** The settings this host lets a sender set. */
  settings: string[];
  /** Whether the framework can give back a message it was handed. */
  interject: boolean;
  /** Whether the framework takes answers and a new message in one call. */
  beside: boolean;
  /** Whether the framework can give its model an audio part. */
  audio: boolean;
  /** Whether the host also takes the answers of a client of the earlier revision. */
  earlier: boolean;
  faults: Faults;
}

const MEMBERS = {
  start: ["messages", "run"],
  send: ["messages", "answers", "results"],
  interject: ["intoInputId", "messages"],
  stop: ["target"],
};
const ENVELOPE = ["protocol", "version", "threadId", "turnId", "kind", "inputId", "forInputId", "require", "metadata"];
const ID = /^[A-Za-z0-9._-]{1,128}$/;

export function check(raw: unknown, able: Abilities): { rejection: Rejection } | { input: Input; notApplied: { path: Path }[] } {
  const malformed = (...path: Path) => ({ rejection: { class: "malformed" as const, path } });
  if (!isObject(raw)) return malformed();

  // What the framework would not get of the messages. It is known before anything is judged, because `require` comes first.
  const isBeside = !able.beside && raw["answers"] !== undefined && raw["messages"] !== undefined;
  const { taken, leftOut } = withoutParts(raw, able);
  const loses = leftOut.length > 0 && !able.faults.has("takes an input without what it requires");
  const isLast = able.faults.has("judges what an input requires last");
  const blank = able.faults.has("takes an empty list where one has to name something");

  const required = raw["require"];
  if (required !== undefined) {
    if (!isListOfNames(required) && !(blank && isEmptyList(required))) return malformed("require");
    // A message counts as implemented for this input only if the framework gets all of it.
    const lacks = (entry: string) => (entry === "run" && refusedSettings(raw, able).length > 0) || (entry === "messages" && (isBeside || loses) && !isLast);
    const entries = (required as string[]).filter((entry) => !able.implemented.includes(entry) || lacks(entry));
    if (entries.length > 0) return { rejection: { class: "not-implemented", path: ["require"], entries } };
    const absent = (required as string[]).findIndex((entry) => raw[entry] === undefined || (isEmptyList(raw[entry]) && !blank));
    if (absent >= 0) return malformed("require", absent);
  }

  const earlier = able.earlier && raw["kind"] === "resume" && raw["version"] === NAMES.earlierVersion;
  const kind = earlier ? "send" : raw["kind"];
  if (kind !== "start" && kind !== "send" && kind !== "interject" && kind !== "stop") {
    return { rejection: { class: "unknown-value", path: ["kind"] } };
  }
  if (kind === "interject" && !able.interject) return { rejection: { class: "not-implemented", path: ["kind"] } };
  if (typeof raw["threadId"] !== "string") return malformed("threadId");
  // Two senders with an empty id would share one conversation.
  if (raw["threadId"] === "" && !able.faults.has("takes an empty conversation id")) return malformed("threadId");

  const isId = (value: unknown) => typeof value === "string" && (ID.test(value) || able.faults.has("takes any string as an id"));
  if (!earlier && (raw["inputId"] !== undefined || kind !== "start") && !isId(raw["inputId"])) return malformed("inputId");
  if (kind === "send") {
    // An empty list carries nothing. An id of an input stands beside an answer or a result, and beside nothing else.
    const carries = (member: string) => raw[member] !== undefined && !isEmptyList(raw[member]);
    const names = carries("answers") || carries("results");
    const takesEmpty = able.faults.has("takes a message list with nothing in it");
    if (!earlier && raw["forInputId"] !== undefined && !names && !takesEmpty) return malformed("forInputId");
    if (!MEMBERS.send.some(carries)) {
      const first = MEMBERS.send.find((member) => raw[member] !== undefined);
      if (first === undefined) return malformed();
      if (!takesEmpty) return malformed(first);
    }
    const guesses = raw["forInputId"] === undefined && able.faults.has("applies an answer that names no input");
    if (!earlier && names && !guesses && !isId(raw["forInputId"])) return malformed("forInputId");
  }
  if (kind === "interject") {
    if (!isId(raw["intoInputId"])) return malformed("intoInputId");
    const messages = raw["messages"];
    if (!Array.isArray(messages) || (messages.length === 0 && !blank)) return malformed("messages");
  }
  if (kind === "stop") {
    const target = raw["target"];
    if (!isObject(target)) return malformed("target");
    if (target["type"] !== "thread") {
      if (typeof target["type"] !== "string") return malformed("target", "type");
      if (target["type"] !== "inputs") return { rejection: { class: "unknown-value", path: ["target", "type"] } };
      const ids = target["inputIds"];
      if (!Array.isArray(ids) || (ids.length === 0 && !blank)) return malformed("target", "inputIds");
      const wrong = ids.findIndex((id) => !isId(id));
      if (wrong >= 0) return malformed("target", "inputIds", wrong);
    }
  }
  for (const [index, message] of listOf(raw["messages"]).entries()) {
    if (!AgMessage.safeParse(message).success) return malformed("messages", index);
  }
  for (const [index, answer] of listOf(raw["answers"]).entries()) {
    if (!AgHitlAnswer.safeParse(answer).success) return malformed("answers", index);
    // Two answers to one question say nothing that a receiver could choose between.
    const earlier = listOf(raw["answers"]).slice(0, index);
    const twice = isObject(answer) && earlier.some((other) => isObject(other) && other["askId"] === answer["askId"]);
    if (twice && !able.faults.has("takes two answers to one question")) return malformed("answers", index, "askId");
  }

  const badResult = listOf(raw["results"]).findIndex((result) => !AgInputToolResult.safeParse(result).success);
  if (badResult >= 0) return malformed("results", badResult);

  // Two calls would leave a gap: a tool can ask something new after the first, and the message would have no place.
  // So this host takes nothing of such an input, and says that it never will. It does not look at its record for that:
  // the same input gets the same refusal, whether or not its answers are the last ones of the pause.
  if (isBeside && !able.faults.has("judges a message beside answers by its record")) {
    return { rejection: able.faults.has("says 'not now' for what it never takes") ? { class: NAMES.notNow } : { class: "not-implemented", path: ["messages"] } };
  }

  const empty = able.faults.has("takes an empty message") ? -1 : taken.findIndex((message) => message.empty);
  // Nothing of the message could be handed over.
  const nothingLeft: Rejection | undefined = empty >= 0 ? { class: "not-implemented", path: ["messages", empty] } : undefined;
  if (nothingLeft !== undefined) return { rejection: nothingLeft };
  if (isLast && loses && isListOfNames(required) && required.includes("messages")) {
    return { rejection: { class: "not-implemented", path: ["require"], entries: ["messages"] } };
  }

  const own = MEMBERS[kind];
  const unknown = Object.keys(raw).filter((member) => !ENVELOPE.includes(member) && !own.includes(member));
  const settings = kind === "start" ? refusedSettings(raw, able) : [];
  const notApplied: { path: Path }[] = [...unknown.map((member) => ({ path: [member] })), ...settings.map((name) => ({ path: ["run", name] }))];
  if (able.faults.has("repeats what it did not apply")) for (const entry of notApplied) Object.assign(entry, { value: raw["run"] });
  if (!able.faults.has("leaves out a part of a message without a word")) notApplied.push(...leftOut.map((path) => ({ path })));
  const whole = leftOut.length === 0 ? raw : { ...raw, messages: taken.map(({ empty: _, ...message }) => message) };
  const input = earlier ? { ...whole, kind, inputId: undefined, forInputId: undefined, earlier } : whole;
  return { input: input as unknown as Input, notApplied: able.faults.has("drops a setting silently") ? [] : notApplied };
}

/** Two inputs are equal as JSON values: the order of members does not count, the order of a list does. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join()}]`;
  if (!isObject(value)) return JSON.stringify(value) ?? "null";
  const members = Object.keys(value).sort();
  return `{${members.map((member) => `${JSON.stringify(member)}:${canonical(value[member])}`).join()}}`;
}

export function isObject(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The messages without the parts that the framework does not take. One that is no message is left to the check of the form. */
function withoutParts(raw: Json, able: Abilities): { taken: (Json & { empty: boolean })[]; leftOut: Path[] } {
  const leftOut: Path[] = [];
  const taken = listOf(raw["messages"]).map((message, index) => {
    if (!isObject(message)) return { empty: false };
    if (able.audio || !AgMessage.safeParse(message).success) return { ...message, empty: false };
    const parts = listOf(message["content"]);
    const content = parts.filter((part, place) => {
      if (!isObject(part) || part["type"] !== "audio") return true;
      leftOut.push(["messages", index, "content", place]);
      return false;
    });
    if (content.length < parts.length && content.length > 0 && able.faults.has("drops the rest of a message with the part")) return { ...message, content: [], empty: false };
    return { ...message, content, empty: content.length === 0 && parts.length > 0 };
  });
  return { taken, leftOut };
}

function isEmptyList(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

function isListOfNames(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every((entry) => typeof entry === "string" && entry.length > 0) && new Set(value).size === value.length;
}

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function refusedSettings(raw: Json, able: Abilities): string[] {
  const run = raw["run"];
  return isObject(run) ? Object.keys(run).filter((name) => !able.settings.includes(name)) : [];
}
