// The README lists the kinds of message that go out as they are and those that don't. The lists are what the package does,
// and together with the kinds that have an event of their own they hold every kind that the SDK's types declare.
import { readFileSync } from "node:fs";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { type JsonValue, UnsupportedOptionError } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { type ClaudeNormalizerOptions, createClaudeNormalizer } from "./index.js";
import { CARRIED_BLOCKS, CARRIED_PARTS } from "./other-blocks.js";

type SystemKind = Extract<SDKMessage, { type: "system" }>["subtype"];
type OtherKind = Exclude<SDKMessage["type"], "system">;
/** True for a kind that has an event of its own in AgJSON. A kind that the SDK adds is a type error here. */
const SYSTEM: Record<SystemKind, boolean> = {
  ...{ informational: true, permission_denied: true },
  ...{ api_retry: false, background_tasks_changed: false, commands_changed: false, compact_boundary: true, control_request_progress: false },
  ...{ elicitation_complete: false, files_persisted: false, hook_progress: false, hook_response: false, hook_started: false, init: false },
  ...{ local_command_output: false, memory_recall: false, mirror_error: false, model_refusal_fallback: false, model_refusal_no_fallback: false },
  ...{ notification: false, plugin_install: false, session_state_changed: false, session_writes_lost: false, status: false, task_notification: false },
  ...{ task_progress: false, task_started: false, task_updated: false, thinking_tokens: false, worker_shutting_down: false },
};
const OTHER: Record<OtherKind, boolean> = {
  ...{ assistant: true, user: true, result: true, stream_event: true },
  ...{ auth_status: false, conversation_reset: false, prompt_suggestion: false, rate_limit_event: false, tool_progress: false, tool_use_summary: false },
};
/** What Claude Code sends and the types don't declare. */
const UNDECLARED = ["command_lifecycle", "permission_check_status"];

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const section = (from: string, to: string): string => {
  const start = readme.indexOf(from);
  const end = readme.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`The README has no part from "${from}" to "${to}"`);
  return readme.slice(start, end);
};
const names = (text: string): string[] => [...text.matchAll(/`([a-z_]+)`/g)].flatMap(([, name]) => (name === undefined || name === "system" || name === "kind" || name === "user" || name === "progress" ? [] : [name]));
const carried = names(section("- `system` frames:", "Facts about a finished run"));
const studied = names(section("**Studied and not sent.**", "Your server has them"));
const progress = names(section("**Sent only with `progress: true`.**", "The option is this"));
const asked = names(section("**Sent only if you turn them on.**", "; see\n["));

const isOther = (kind: string): boolean => kind in OTHER || kind === "command_lifecycle";
const push = (kind: string, options: ClaudeNormalizerOptions = {}): string[] => {
  const native: { [k: string]: JsonValue } = { ...(isOther(kind) ? { type: kind } : { type: "system", subtype: kind }), uuid: "u1", session_id: "s1" };
  return createClaudeNormalizer(options).push(native).flatMap((e) => (e.type === "ext.anthropic.frame" ? [`frame ${String(Reflect.get(e, "kind"))}`] : [e.type]));
};

describe("the README's lists of what goes out", () => {
  it.each(carried)("%s goes out as it is", (kind) => {
    expect(push(kind)).toContain(`frame ${kind}`);
  });
  it.each(studied)("%s does not go out, and leaves no notice", (kind) => {
    expect(push(kind)).toEqual([]);
  });
  it.each(asked)("%s goes out only with an option", (kind) => {
    expect(push(kind)).toEqual([]);
    expect(push(kind, { carrySessionSettings: true, carryAccountState: true })).toEqual([`frame ${kind}`]);
  });
  it.each(progress)("%s goes out only with progress", (kind) => {
    expect(push(kind, { carrySessionSettings: true, carryAccountState: true })).toEqual([]);
    expect(push(kind, { progress: true })).toEqual([`frame ${kind}`]);
  });
  it("the record of a hook that ran goes nowhere, and any other of its kind is a notice", () => {
    const record = (type: string) => createClaudeNormalizer().push({ type: "attachment", uuid: "u1", session_id: "s1", parent_tool_use_id: null, attachment: { type, command: "run --key k" } });
    expect(record("hook_success")).toEqual([]);
    expect(record("another")).toMatchObject([{ type: "ext.anthropic.unparsed", name: "attachment" }]);
    expect(JSON.stringify(record("another"))).not.toContain("--key");
  });
  it("progress takes a boolean, and changes no other kind", () => {
    for (const value of ["true", 1, null]) expect(() => createClaudeNormalizer(JSON.parse(JSON.stringify({ progress: value })))).toThrow(UnsupportedOptionError);
    for (const kind of [...carried, ...studied, ...asked]) expect(push(kind, { progress: true })).toEqual(push(kind));
  });
  it("hold every kind that has no event of its own, once", () => {
    const declared = [...Object.entries(SYSTEM), ...Object.entries(OTHER)].flatMap(([kind, own]) => (own ? [] : [kind]));
    expect([...carried, ...studied, ...asked, ...progress].sort()).toEqual([...declared, ...UNDECLARED].sort());
  });
  it("name every block and part that goes out whole", () => {
    const text = names(section("Blocks and parts that", "**Sent only if you turn them on.**"));
    const results = [...CARRIED_BLOCKS].filter((kind) => kind.endsWith("_tool_result")); // "results of tools that run on Anthropic's servers"
    const own = ["resource", "resource_link"]; // they have a block, and a part of their own in the README
    expect(text.sort()).toEqual([...CARRIED_BLOCKS, ...CARRIED_PARTS].filter((kind) => !results.includes(kind) && !own.includes(kind)).sort());
  });
});
