/**
 * kept-out.ts: what Claude Code tells the app and what stays on the server
 * unless the app turns it on. Every value of that kind is dropped here and
 * nowhere else: from a frame before it is mapped, and the cost from the events.
 */
import type { AgEvent, CarryOption, JsonValue } from "@silverprotocol/core";

type Json = { readonly [k: string]: JsonValue };
type Carry = Readonly<Record<CarryOption, boolean>>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const REMOVED = "[removed]";

/** `o` without the named members; `o` itself where it has none of them. */
function without<T extends object>(o: T, names: readonly string[]): T {
  if (!names.some((n) => Object.hasOwn(o, n))) return o;
  const out = { ...o };
  for (const n of names) Reflect.deleteProperty(out, n);
  return out;
}
/** `o` with `change` over one member, if it is there. */
function over(o: Json, name: string, change: (v: JsonValue) => JsonValue): Json {
  const v = Object.hasOwn(o, name) ? o[name] : undefined;
  if (v === undefined) return o;
  const next = change(v);
  return next === v ? o : { ...o, [name]: next };
}
const each = (v: JsonValue, change: (o: Json) => Json): JsonValue => (Array.isArray(v) ? v.map((x) => (isObject(x) ? change(x) : x)) : v);
/** Every text of a tool result's content through `change`. */
const texts = (v: JsonValue, change: (t: string) => string): JsonValue =>
  typeof v === "string" ? change(v) : each(v, (p) => over(p, "text", (t) => (typeof t === "string" ? change(t) : t)));

/** What the answer to `/context` says in data: the server's tools, and the session's files, agents and skills. */
const CONTEXT_NUMBERS = new Set(["model", "total_tokens", "raw_max_tokens", "percentage", "over_limit", "categories"]);
function contextUsage(v: JsonValue, carry: Carry): JsonValue {
  if (!isObject(v)) return v;
  return Object.fromEntries(Object.entries(v).filter(([k]) => CONTEXT_NUMBERS.has(k) || (k === "mcp_tools" ? carry.carryToolList : carry.carrySessionSettings)));
}

function assistant(frame: Json, carry: Carry): Json {
  let out = frame;
  if (!carry.carryAccountState) out = without(out, ["usage_report"]);
  else if (!carry.carryCost) out = over(out, "usage_report", withoutMoney);
  if (!carry.carryToolList || !carry.carrySessionSettings) out = over(out, "context_usage", (v) => contextUsage(v, carry));
  return carry.carryDiagnostics ? out : over(out, "message", (m) => (isObject(m) ? without(m, ["diagnostics"]) : m));
}
/** The report of `/usage` without what the session cost and what was spent. */
function withoutMoney(v: JsonValue): JsonValue {
  if (Array.isArray(v)) return v.map(withoutMoney);
  if (!isObject(v)) return v;
  return Object.fromEntries(Object.entries(v).filter(([k]) => !/cost|credits|currency|monthly_limit/i.test(k)).map(([k, x]) => [k, withoutMoney(x)]));
}

function toolResult(frame: Json, carry: Carry): Json {
  let out = frame;
  const change = (by: (t: string) => string): void => {
    const content = (v: JsonValue): JsonValue => texts(v, by);
    out = over(out, "message", (m) => (isObject(m) ? over(m, "content", (c) => each(c, (b) => (b["type"] === "tool_result" ? over(b, "content", content) : b))) : m));
    out = over(out, "tool_use_result", (r) => (typeof r === "string" ? by(r) : isObject(r) ? over(r, "content", content) : r));
  };
  const report = frame["tool_use_result"];
  if (!carry.carryDiagnostics && isObject(report) && typeof report["agentId"] === "string") {
    const path = report["outputFile"];
    if (typeof path === "string" && path !== "") change((t) => t.replaceAll(path, REMOVED));
    out = over(out, "tool_use_result", (r) => (isObject(r) ? without(r, ["outputFile", "canReadOutputFile"]) : r));
  }
  return out;
}

/** The address as read, or undefined for what is none. */
function addressOf(text: string): URL | undefined {
  try {
    return new URL(text);
  } catch {
    return undefined;
  }
}
/** An address that doesn't lead into the server's own files: neither `file:` nor a path, also one with a drive's letter. */
export const isPublicAddress = (uri: unknown): boolean => {
  const address = typeof uri === "string" ? addressOf(uri) : undefined;
  return address !== undefined && !/^(?:file|[a-z]):$/.test(address.protocol);
};
/** The files that a task gave by reference, without those on the server itself. */
const publicLinks = (v: JsonValue): JsonValue => (Array.isArray(v) ? v.filter((link) => isObject(link) && isPublicAddress(link["uri"])) : []);

/** The frame as far as it may go out; undefined when nothing of it is left. */
export function keepOut(frame: JsonValue, carry: Carry, showsMode: boolean): JsonValue | undefined {
  if (!isObject(frame)) return frame;
  switch (frame["type"] === "system" ? frame["subtype"] : frame["type"]) {
    case "assistant":
      return assistant(frame, carry);
    case "user":
      return toolResult(frame, carry);
    case "status": {
      if (carry.carrySessionSettings || showsMode || !Object.hasOwn(frame, "permissionMode")) return frame;
      const { status, compact_result: result, compact_error: error } = frame;
      return (status ?? result ?? error ?? null) === null ? undefined : without(frame, ["permissionMode"]);
    }
    case "task_notification":
      return carry.carryDiagnostics ? frame : over(without(frame, ["output_file"]), "resource_links", publicLinks);
    case "memory_recall":
      return carry.carryDiagnostics ? frame : over(frame, "memories", (v) => each(v, (m) => without(m, ["path"])));
    case "mirror_error":
      return carry.carryDiagnostics ? frame : over(frame, "key", (k) => (isObject(k) ? without(k, ["projectKey", "subpath"]) : k));
    default:
      return frame;
  }
}

/** What says which message it is. */
const WHICH = ["type", "subtype", "uuid", "session_id"];
const only = (o: Json, keep: (name: string) => boolean): Json => Object.fromEntries(Object.entries(o).filter(([k]) => WHICH.includes(k) || keep(k)));
/** The frames that go out only if the app turns them on, each as far as it did; undefined for any other, and with nothing turned on. */
export function turnedOn(frame: Json, carry: Carry, showsProgress: boolean, showsMode: boolean): Json | undefined {
  const isOfTools = (name: string): boolean => name === "tools" || name === "mcp_servers";
  switch (frame["type"] === "system" ? frame["subtype"] : frame["type"]) {
    case "init":
      if (!carry.carryToolList && !carry.carrySessionSettings && !showsMode) return undefined;
      return only(frame, (name) => (isOfTools(name) ? carry.carryToolList : carry.carrySessionSettings || (showsMode && name === "permissionMode")));
    case "commands_changed":
      return carry.carrySessionSettings ? frame : undefined;
    case "rate_limit_event":
      return carry.carryAccountState ? frame : undefined;
    case "api_retry":
    case "tool_progress":
    case "session_state_changed":
    case "elicitation_complete":
      return showsProgress ? frame : undefined;
    default:
      return undefined;
  }
}

/** Takes what a run cost in money out of the events, which this package made anew for this call. It reads the cost
 *  itself, so this comes last. */
export function withoutCost(events: AgEvent[]): AgEvent[] {
  for (const e of events) {
    if (e.type === "ext.anthropic.result-meta") {
      for (const name of ["modelUsage", "modelUsageSinceLastResult"]) {
        const perModel: unknown = Reflect.get(e, name);
        if (typeof perModel !== "object" || perModel === null) continue;
        for (const [model, facts] of Object.entries(perModel)) {
          dropCost(facts);
          if (isObject(facts) && Object.keys(facts).length === 0) Reflect.deleteProperty(perModel, model);
        }
        if (Object.keys(perModel).length === 0) Reflect.deleteProperty(e, name);
      }
    } else if (!e.type.startsWith("ext.")) {
      dropCost(Reflect.get(e, "usage"));
    }
  }
  return events;
}
/** A copy without amounts of money. */
export function withoutCostOf<T extends object>(usage: T): T {
  const out = structuredClone(usage);
  dropCost(out);
  return out;
}
function dropCost(usage: unknown): void {
  if (typeof usage !== "object" || usage === null) return;
  for (const name of ["costUsd", "costScope", "costBasis"]) Reflect.deleteProperty(usage, name);
  const byModel: unknown = Reflect.get(usage, "byModel");
  if (typeof byModel === "object" && byModel !== null) Object.values(byModel).forEach(dropCost);
}
