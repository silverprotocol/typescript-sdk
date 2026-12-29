/**
 * The last check before an event leaves a package (producer conformance, SPEC
 * §0.2): an event that doesn't fit the schema would be ignored by every client,
 * with no sign on the server.
 */
import { AgEvent } from "./agjson.js";
import { exceedsDepth } from "./depth.js";
import { AG_EVENT_MAX_DEPTH, isJsonValue } from "./wire.js";

/** The `code` of the `error` event that says an event did not fit the schema. */
export const INVALID_EVENT_CODE = "InvalidEvent";

/** The code of the `error` event in the place of one that came for a message closed so long ago that its turn is no longer known. */
export const TOO_LATE_CODE = "too_late";

/** Members that only add to what an event says. Without one of these it still says the same. */
const EXTRAS = ["usage", "model", "providerMetadata", "_meta", "citations", "itemId", "title"];

/**
 * What the close of a turn can do without, and what stands in for the rest: a
 * turn that the framework ended keeps the end it had. SPEC §8.0 names the finish
 * reason's fallback, with the native word in `finishReasonRaw`.
 */
const CLOSES: { readonly [type: string]: { extras: readonly string[]; standIn: Members } | undefined } = {
  "turn.done": { extras: ["finishReasonRaw"], standIn: { finishReason: "unknown" } },
  "turn.error": { extras: ["code", "retriable"], standIn: { message: "The run ended with an error" } },
  "turn.abort": { extras: ["reason"], standIn: {} },
};

/** Where an event holds any JSON at all: the schema asks nothing more of these than that they are JSON. */
const OPEN: { readonly [type: string]: readonly string[] | undefined } = {
  "tool.done": ["structuredContent", "uiData", "sideData"],
  "tool.args.assembled": ["input"],
  "state.delta": ["patch"],
  "state.snapshot": ["snapshot"],
  data: ["data"],
  "provider-raw": ["raw"],
};

type Members = { [k: string]: unknown };
const isMembers = (v: unknown): v is Members => typeof v === "object" && v !== null && !Array.isArray(v);

/** `v` with null for the open JSON it holds. The schema copies what it checks, so a large tool result is left out of that. */
function withoutOpenJson(v: unknown): unknown {
  if (!isMembers(v) || typeof v["type"] !== "string") return v;
  const out: Members = { ...v };
  if (v["type"].startsWith("ext.")) {
    for (const k of Object.keys(out)) if (k !== "_meta" && typeof out[k] === "object") out[k] = null;
    return out;
  }
  for (const k of OPEN[v["type"]] ?? []) if (typeof out[k] === "object") out[k] = null;
  if (Array.isArray(out["content"])) out["content"] = out["content"].map(withoutOpenJson);
  if ("block" in out) out["block"] = withoutOpenJson(out["block"]);
  return out;
}

/** Whether a client's ingest takes `ev` as the event it is. Never throws. */
export function fitsSchema(ev: unknown): boolean {
  try {
    if (isJsonValue(ev)) return !exceedsDepth(ev, AG_EVENT_MAX_DEPTH) && matches(withoutOpenJson(ev));
    // An event can hold what isn't plain JSON: a member that is undefined, or a
    // Date or class instance from a host that emits by itself. What the client
    // gets is its JSON form.
    const sent: unknown = JSON.parse(JSON.stringify(ev));
    return !exceedsDepth(sent, AG_EVENT_MAX_DEPTH) && matches(withoutOpenJson(sent));
  } catch {
    return false;
  }
}

function matches(ev: unknown): boolean {
  const schema = AgEvent as unknown as { validate?: (v: unknown) => boolean };
  return typeof schema.validate === "function" ? schema.validate(ev) : AgEvent.safeParse(ev).success;
}

/**
 * `ev` with only what fits of its extras, or undefined when nothing makes it
 * fit. `reported` is false when only counters of its usage are missing: a count
 * nobody can read is the same as no count.
 */
export function withFittingExtras<E extends object>(ev: E): { ev: E; reported: boolean } | undefined {
  const given = ev as Members;
  const close = CLOSES[String(given["type"])];
  const extras = [...EXTRAS, ...(close?.extras ?? [])];
  let core: Members = Object.fromEntries(Object.entries(given).filter(([k]) => !extras.includes(k)));
  let reported = false;
  if (!fitsSchema(core)) {
    if (close === undefined) return undefined;
    const word = given["finishReason"];
    core = { ...core, ...close.standIn, ...("finishReason" in close.standIn && typeof word === "string" ? { finishReasonRaw: word } : {}) };
    if (!fitsSchema(core)) return undefined;
    reported = true;
  }
  for (const k of extras) {
    if (!(k in given) || k in core) continue;
    const v = given[k];
    if (fitsSchema({ ...core, [k]: v })) core[k] = v;
    else if (k !== "usage") reported = true;
    else {
      const counts = isMembers(v) ? Object.entries(v).filter(([name, n]) => fitsSchema({ ...core, usage: { [name]: n } })) : [];
      if (counts.length > 0) core[k] = Object.fromEntries(counts);
    }
  }
  return { ev: core as E, reported };
}

/** The message, tool call or block an event opens, and those it goes on with. */
export function subjectsOf(ev: object): { opens?: string; names: string[] } {
  const { type, id, messageId, toolCallId } = ev as Members;
  const key = (what: string, v: unknown): string => `${what} ${typeof v === "string" ? v : `(${typeof v}) ${JSON.stringify(v)}`}`;
  const names = "messageId" in ev ? [key("message", messageId)] : []; // a message can lack its id
  if (type === "message.start") return { opens: key("message", id), names: [] };
  if (type === "tool.start") return { opens: key("call", toolCallId), names };
  if (type === "text.start" || type === "reasoning.start") return { opens: key("block", id), names };
  if (type === "message.end") names.push(key("message", id));
  if (typeof type === "string" && type.startsWith("tool.")) names.push(key("call", toolCallId));
  if (typeof type === "string" && (type.startsWith("text.") || type.startsWith("reasoning."))) names.push(key("block", id));
  return { names };
}
