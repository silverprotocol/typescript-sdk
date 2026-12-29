/**
 * Members of the native events that an emitted event takes as they are: an id, a name, a piece
 * of text. The outer guard checks only the kind of a native, and a provider or a custom model can
 * send a member of another type. An event that carried it would not fit the schema: a client
 * ignores such an event, and a turn whose end is ignored stays open.
 *
 * A required member of the wrong type makes the native unreadable. Any other is left out, and the
 * rest of the native is mapped: an optional one may be absent or `null`, an expected one is
 * always there. An `ifThere` one is required, unless it is absent or `null`. Usage counters are
 * not checked here: `mapUsage` takes numbers only.
 */
import type { JsonValue } from "@silverprotocol/core";

type Json = { readonly [k: string]: JsonValue };
type Members = { readonly required?: readonly string[]; readonly ifThere?: readonly string[]; readonly expected?: readonly string[]; readonly optional?: readonly string[] };

const isObject = (v: JsonValue | undefined): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** Paths inside `data.event`, by its `type`. */
const EVENTS: { readonly [type: string]: Members } = {
  // A server can give a message no id: its pieces of text have none either.
  "response.output_text.delta": { required: ["delta"], ifThere: ["item_id"] },
  "response.reasoning_summary_text.delta": { required: ["item_id", "delta"] },
  "response.refusal.delta": { required: ["delta"], ifThere: ["item_id"] },
  "response.refusal.done": { required: ["refusal"], ifThere: ["item_id"] },
  "response.function_call_arguments.delta": { required: ["item_id", "delta"] },
  "response.function_call_arguments.done": { required: ["item_id"] },
  "response.completed": { optional: ["response.incomplete_details.reason"] },
  "response.incomplete": { optional: ["response.incomplete_details.reason"] },
  "response.failed": { optional: ["response.error.message", "response.error.code"] },
};

const CALL: Members = { required: ["rawItem.callId"], optional: ["rawItem.id"] };
const CALLS: { readonly [type: string]: Members } = {
  function_call: {}, // mapped from the reply's own events
  hosted_tool_call: { required: ["rawItem.name"], optional: ["rawItem.id", "rawItem.output"] },
  shell_call: CALL,
  apply_patch_call: CALL,
  computer_call: CALL,
  program: CALL,
};
const RESULTS: { readonly [type: string]: Members } = {
  function_call_result: { required: ["rawItem.callId"] },
  shell_call_output: { required: ["rawItem.callId"] },
  computer_call_result: { required: ["rawItem.callId"], expected: ["rawItem.output.data"] },
  apply_patch_call_output: { required: ["rawItem.callId"], optional: ["rawItem.output"] },
  program_output: { required: ["rawItem.callId"], expected: ["rawItem.output"] },
};

function read(v: JsonValue, path: string): JsonValue | undefined {
  let at: JsonValue | undefined = v;
  for (const key of path.split(".")) at = isObject(at) && Object.hasOwn(at, key) ? at[key] : undefined;
  return at;
}

/** A copy of `v` without the member at `path`. */
function without(v: JsonValue, path: readonly string[]): JsonValue {
  const [key, ...rest] = path;
  if (!isObject(v) || key === undefined) return v;
  if (rest.length > 0) return { ...v, [key]: without(v[key] ?? null, rest) };
  return Object.fromEntries(Object.entries(v).filter(([k]) => k !== key));
}

/** The members to check in the event or run item, or `undefined` when its kind can't be read. */
function membersOf(name: JsonValue | undefined, body: JsonValue): Members | undefined {
  if (name === undefined) {
    const type = read(body, "type");
    if (type === "response.output_item.added") {
      // A call with no id or no name yet is not opened here.
      const call = read(body, "item.type") === "function_call";
      if (!call || read(body, "item.call_id") === undefined || read(body, "item.name") === undefined) return {};
      return { required: ["item.call_id", "item.name"], optional: ["item.id"] };
    }
    return typeof type === "string" && Object.hasOwn(EVENTS, type) ? EVENTS[type] : {};
  }
  const type = read(body, "rawItem.type");
  // A kind that is not known is named later, by its own notice.
  if (name === "tool_called") return typeof type !== "string" ? undefined : Object.hasOwn(CALLS, type) ? CALLS[type] : {};
  if (name === "tool_output") return typeof type === "string" && Object.hasOwn(RESULTS, type) ? RESULTS[type] : typeof type === "string" ? {} : { required: ["rawItem.callId"] };
  if (name === "tool_search_called") return { optional: ["rawItem.id"] };
  if (name === "handoff_occurred") return { required: ["rawItem.callId"], expected: ["targetAgent.name"] };
  if (name === "tool_approval_requested") {
    // The ask names its call: a hosted one by its item id, any other by its call id. Another
    // id could name another call, or one the client doesn't know.
    if (typeof type === "string" && type !== "hosted_tool_call" && Object.hasOwn(CALLS, type)) return { required: ["rawItem.callId"] };
    const id = ["rawItem.callId", "rawItem.id"].find((path) => (read(body, path) ?? null) !== null);
    return id === undefined ? {} : { required: [id] };
  }
  return {};
}

/** The native to map (`undefined`: it can't be read), and whether anything of it was left out. */
export function readable(native: Json): { native: Json | undefined; whole: boolean } {
  const runItem = native.type === "run_item_stream_event";
  const model = !runItem && native.type === "raw_model_stream_event" && read(native, "data.type") === "model";
  if (!runItem && !model) return { native, whole: true };
  const at = runItem ? ["item"] : ["data", "event"];
  const body = read(native, at.join(".")) ?? null;
  const members = membersOf(runItem ? (native.name ?? null) : undefined, body);
  const isNoText = (path: string): boolean => typeof read(body, path) !== "string";
  if (members === undefined || members.required?.some(isNoText) || members.ifThere?.some((path) => (read(body, path) ?? null) !== null && isNoText(path))) return { native: undefined, whole: false };
  let out: JsonValue = native;
  let whole = true;
  for (const path of [...(members.expected ?? []), ...(members.optional ?? [])]) {
    const value = read(body, path);
    if (typeof value === "string") continue;
    if (value !== undefined) out = without(out, [...at, ...path.split(".")]);
    if ((value ?? null) !== null || members.expected?.includes(path)) whole = false;
  }
  return { native: isObject(out) ? out : undefined, whole };
}
