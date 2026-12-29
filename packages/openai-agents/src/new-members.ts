/**
 * Objects of the API or the SDK that this package passes on as they came. What it knows of them goes out
 * unchanged: ids, fixed words, and what a model, a tool, a file or the app put there. A member that it doesn't know
 * goes out without known forms of keys, with all that stands in it.
 */
import type { JsonValue } from "@silverprotocol/core";

/** `true`: goes out as it came. A list in brackets: each entry of an array. */
export type Known = true | readonly [Known] | { readonly [name: string]: Known };

const CALLER = { type: true, callerId: true } as const;
const ANNOTATION = { type: true, index: true, start_index: true, end_index: true, file_id: true, filename: true, container_id: true, url: true, title: true } as const;
/** A tool as the app or its server defined it: names, descriptions, schemas and settings are theirs. */
const TOOL = {
  type: true, name: true, functionName: true, namespace: true, description: true, parameters: true, output_schema: true, outputSchema: true, strict: true, format: true, defer_loading: true, deferLoading: true,
  server_label: true, server_description: true, connector_id: true, allowed_tools: true, allowed_callers: true, allowedCallers: true, require_approval: true,
} as const;
/** What the model asks a built-in tool for. */
const ACTION = {
  type: true, query: true, queries: true, url: true, pattern: true,
  commands: true, timeoutMs: true, timeout_ms: true, maxOutputLength: true, max_output_length: true,
  path: true, diff: true, moveTo: true, move_to: true,
  x: true, y: true, button: true, text: true, keys: true, scroll_x: true, scroll_y: true,
} as const;

export const KNOWN = {
  /** The counts that have no field of ours: any text among them is one that nobody expects. */
  usage: {},
  annotations: [{ ...ANNOTATION, url_citation: ANNOTATION }],
  caller: CALLER,
  action: ACTION,
  actions: [ACTION],
  shellEntry: { stdout: true, stderr: true, outcome: { type: true, exitCode: true } },
  tools: [{ ...TOOL, tools: [TOOL] }],
  functionResult: { type: true, id: true, name: true, namespace: true, callId: true, status: true, caller: CALLER, output: true },
  compaction: { type: true, id: true, encrypted_content: true },
  sources: [{ type: true, url: true, name: true }],
  fileHits: [{ attributes: true, file_id: true, filename: true, score: true, text: true }],
  programOutputs: [{ type: true, logs: true, url: true }],
  listedTools: [{ name: true, description: true, input_schema: true, annotations: true }],
  /** Its `message` is not here: a sentence of OpenAI's, which goes out without known forms of keys too. */
  safetyChecks: [{ id: true, code: true }],
} as const satisfies { readonly [kind: string]: Known };

const isObject = (v: JsonValue): v is { readonly [k: string]: JsonValue } => typeof v === "object" && v !== null && !Array.isArray(v);

/** A text that a provider has sealed and needs back as it was, by the name of its member. */
export const isSealed = (name: string, value: unknown): value is string =>
  typeof value === "string" && /^(?:signature|thoughtSignature|thought_signature|encrypted[_A-Z].*)$/s.test(name);

/** `cleaned`, with every sealed text of `value` as it was. */
export function keepSealed(value: JsonValue, cleaned: JsonValue): JsonValue {
  if (Array.isArray(value)) return Array.isArray(cleaned) && cleaned.length === value.length ? value.map((v, i) => keepSealed(v, cleaned[i]!)) : cleaned;
  if (!isObject(value) || !isObject(cleaned)) return cleaned;
  const sealed = Object.entries(value).filter(([k, v]) => isSealed(k, v));
  return Object.fromEntries([...Object.entries(cleaned).map(([k, v]): [string, JsonValue] => [k, Object.hasOwn(value, k) ? keepSealed(value[k]!, v) : v]), ...sealed]);
}

/** `value` with everything that `known` doesn't name put through `clean`, all of one object together and once. */
export function cleanNew(value: JsonValue, known: Known, clean: (v: JsonValue) => JsonValue): JsonValue {
  if (known === true) return value;
  if (Array.isArray(known)) return Array.isArray(value) ? value.map((v) => cleanNew(v, known[0] as Known, clean)) : clean(value);
  if (!isObject(value)) return clean(value);
  const isNew = (k: string): boolean => !Object.hasOwn(known, k);
  const entries = Object.entries(value).filter(([k]) => k !== "__proto__");
  const fresh = entries.filter(([k]) => isNew(k));
  const cleaned = fresh.length > 0 ? clean(Object.fromEntries(fresh)) : {};
  return Object.fromEntries(
    entries.flatMap(([k, v]): [string, JsonValue][] => {
      if (!isNew(k)) return [[k, cleanNew(v, (known as { readonly [name: string]: Known })[k]!, clean)]];
      return isObject(cleaned) && Object.hasOwn(cleaned, k) ? [[k, cleaned[k]!]] : [];
    }),
  );
}
