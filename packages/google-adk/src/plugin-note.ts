/**
 * What the input converter hands to the plugin: a note in the payload of ADK's own confirmation response, so that
 * it stands in ADK's session and nowhere else. Internal to @silverprotocol/google-adk.
 */
import { type JsonValue, toJsonValue } from "@silverprotocol/core";
import { isJsonObject } from "./json-guards.js";

/** The payload's member. An app never puts a payload from a client into ADK: it would be read as this package's own. */
export const NOTE = "silverprotocol:note";

/** The name under which ADK asks for a yes. */
export const APPROVAL = "adk_request_confirmation";

/** The entry of an event's `customMetadata` in which the plugin names the calls that wait for a person, among the results that the
 *  event holds. ADK takes that off an event that holds another call's result too. No client gets the entry. */
export const WAITING = "silverprotocol:waiting";

export interface PluginNote {
  /** The arguments that the person approved, in place of the model's. */
  edited?: { readonly [k: string]: JsonValue };
  /** What the person gave for a value that the tool asked for with its request. */
  value?: JsonValue;
  /** Why the person said no. */
  reason?: string;
  /** New messages that came with the answers, as Gemini's contents. */
  messages?: readonly JsonValue[];
}

/** The member of a run's own `RunConfig` that holds what a sender chose. ADK hands that object to each callback of the run, and
 *  puts it into no event and no session. */
export const CHOSEN = "silverprotocol/settings";
export interface ChosenSettings {
  model?: string;
  /** A level of Gemini's thinking, as the app listed it. */
  effort?: string;
  /** The agents it is for. Left out: the one at the top, alone. */
  agents?: readonly string[];
}
/** The choice as it travels: the converter has held it against the app's lists, and the seal says so to the plugin. */
export interface SealedSettings {
  settings: ChosenSettings;
  seal: string;
}

/** Gives a text's seal: the same for the same text and secret, and nobody can make one without the secret. */
export interface NoteSealer {
  seal(text: string): string;
}

/** Tells a real seal of a text from any other value. */
export interface NoteReader {
  sealed(text: string, seal: unknown): boolean;
}

/** The one question that a note answers. The id of a call alone can come again, in another session or a later run. */
export interface NotePlace {
  readonly session: string;
  /** The run that asked. */
  readonly invocation: string;
  /** ADK's own id of the question. */
  readonly request: string;
  readonly call: string;
}

/** A value as JSON with its keys in one order, since a store can change it. */
export function ordered(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(ordered).join()}]`;
  if (!isJsonObject(value)) return JSON.stringify(value) ?? "null";
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${ordered(value[key] ?? null)}`).join()}}`;
}

/** What a note's seal stands for: this whole note, for this question. */
const textOf = ({ session, invocation, request, call }: NotePlace, note: JsonValue): string => ordered([session, invocation, request, call, note]);

const textOfChoice = (settings: JsonValue): string => ordered(["settings", settings]);
export const sealChoice = (settings: ChosenSettings, sealer: NoteSealer): SealedSettings => ({ settings, seal: sealer.seal(textOfChoice(toJsonValue(settings))) });

/** A choice that the converter has sealed. Any other is none: nothing has held it against the app's lists. */
export function readChoice(held: unknown, reader: NoteReader): ChosenSettings | undefined {
  if (!isJsonObject(held)) return undefined;
  const { settings, seal } = held;
  if (!isJsonObject(settings) || !reader.sealed(textOfChoice(settings), seal)) return undefined;
  const { model, effort, agents } = settings;
  return {
    ...(typeof model === "string" ? { model } : {}),
    ...(typeof effort === "string" ? { effort } : {}),
    ...(Array.isArray(agents) ? { agents: agents.filter((name): name is string => typeof name === "string") } : {}),
  };
}

/** The payload with a note for one question. */
export function writeNote(place: NotePlace, note: JsonValue, sealer: NoteSealer): { [k: string]: JsonValue } {
  return { [NOTE]: { note, seal: sealer.seal(textOf(place, note)) } };
}

/** Whether a value has a member under the note's name, at any depth. */
export function holdsNote(value: unknown): boolean {
  const rest: unknown[] = [value];
  while (rest.length > 0) {
    const one = rest.pop();
    if (typeof one !== "object" || one === null) continue;
    if (Object.hasOwn(one, NOTE)) return true;
    for (const inner of Object.values(one)) rest.push(inner); // a spread of a long list would be too much for the stack
  }
  return false;
}

/** Whether a confirmation's payload has changed arguments for the plugin, with a real seal or not. */
export function holdsEdit(payload: unknown): boolean {
  const held = isJsonObject(payload) && Object.hasOwn(payload, NOTE) ? payload[NOTE] : undefined;
  return isJsonObject(held) && isJsonObject(held["note"]) && held["note"]["edited"] !== undefined;
}

/** The note for this question in a confirmation's payload. One without the right seal is none: this package did not write it. */
export function readNote(payload: unknown, place: NotePlace, reader: NoteReader): PluginNote | undefined {
  const held = isJsonObject(payload) && Object.hasOwn(payload, NOTE) ? payload[NOTE] : undefined;
  if (!isJsonObject(held) || !isJsonObject(held["note"]) || !reader.sealed(textOf(place, held["note"]), held["seal"])) return undefined;
  const note = held["note"];
  const { edited, value, reason, messages } = note;
  return {
    ...(isJsonObject(edited) ? { edited } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(typeof reason === "string" ? { reason } : {}),
    ...(Array.isArray(messages) ? { messages } : {}),
  };
}
