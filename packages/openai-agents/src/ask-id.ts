/**
 * The id of the question for a request of the SDK's. The stream and the converter make it with one function, so that an answer
 * finds its question.
 */
import { approvalAskId, type JsonValue, type KnownMembers, memberFilter, toJsonValueSafe } from "@silverprotocol/core";
import { toolOfRequest } from "./input-tools.js";
import { carriedToolConfig } from "./tool-config.js";
import { parseVendorJson } from "./vendor-json.js";
import { hidesArguments } from "./warnings.js";

const COMPUTER_ACTION = { type: "plain", x: "plain", y: "plain", button: "plain", keys: "plain", text: "plain", scroll_x: "plain", scroll_y: "plain", path: [{ x: "plain", y: "plain" }] } as const;
/** What this package knows of the actions of OpenAI's own tools. */
export const ACTIONS = {
  shell_action: { type: "plain", commands: "plain", timeoutMs: "plain", timeout_ms: "plain", maxOutputLength: "plain", max_output_length: "plain" },
  patch_operation: { type: "plain", path: "plain", diff: "plain", moveTo: "plain", move_to: "plain" },
  computer_action: COMPUTER_ACTION,
  computer_actions: [COMPUTER_ACTION],
} as const satisfies { readonly [kind: string]: KnownMembers };

const member = (from: unknown, name: string): unknown => (typeof from === "object" && from !== null ? Reflect.get(from, name) : undefined);

/** The action of a shell, patch or computer call, without what never goes out. */
export function actionOf(rawItem: unknown): { kind: keyof typeof ACTIONS; value: JsonValue } | undefined {
  switch (member(rawItem, "type")) {
    case "shell_call":
      return { kind: "shell_action", value: carriedToolConfig(member(rawItem, "action") ?? {}) };
    case "apply_patch_call":
      return { kind: "patch_operation", value: carriedToolConfig(member(rawItem, "operation") ?? {}) };
    case "computer_call": {
      const actions = member(rawItem, "actions");
      return { kind: Array.isArray(actions) ? "computer_actions" : "computer_action", value: carriedToolConfig(actions ?? member(rawItem, "action") ?? {}) };
    }
    default:
      return undefined;
  }
}

/**
 * What the model asked for. A function's arguments are its text; of an action it is what goes out by default, whatever the app
 * has turned on, since the converter can't know that.
 */
export function askedArguments(rawItem: unknown): JsonValue {
  // The converter holds the SDK's live object. An event has it as this function reads it.
  const action = actionOf(toJsonValueSafe(rawItem));
  if (action !== undefined) return memberFilter({ carryOriginal: false, carryErrorText: false })(action.kind, action.value, ACTIONS[action.kind]).value;
  const text = member(rawItem, "arguments");
  return typeof text === "string" ? text : null;
}

/** What the mark in the id is made from: the arguments as their event has them, never more. So two texts with the same values are the
 *  same. A text that is no JSON counts as it is. */
function sentArguments(rawItem: unknown): JsonValue {
  const wrote = askedArguments(rawItem);
  if (typeof wrote !== "string") return wrote;
  if (wrote === "") return {};
  try {
    return parseVendorJson(wrote).value;
  } catch {
    return wrote;
  }
}

/** The id of the reply that asked for `rawItem`, in a run inside another. `runs`: the texts of saved runs, as the SDK keeps them. */
function replyInside(runs: Iterable<unknown>, rawItem: unknown): { reply: unknown } | undefined {
  const same = (one: unknown): string => JSON.stringify([member(one, "type"), member(one, "callId"), member(one, "name"), askedArguments(one)]);
  for (const text of runs) {
    let run: unknown;
    try {
      run = JSON.parse(String(text));
    } catch {
      continue; // nothing of it can be read
    }
    const inner = member(run, "pendingAgentToolRuns");
    const deeper = replyInside(typeof inner === "object" && inner !== null ? Object.values(inner) : [], rawItem);
    if (deeper !== undefined) return deeper;
    const waits = member(member(member(run, "currentStep"), "data"), "interruptions");
    if (Array.isArray(waits) && waits.some((one: unknown) => same(member(one, "rawItem")) === same(rawItem))) return { reply: member(member(run, "lastModelResponse"), "responseId") };
  }
  return undefined;
}

/** The id of the reply in which `rawItem` waits, from the SDK's `RunState`. The run of an agent that is used as a tool has its own. */
export function replyOf(state: object, rawItem: unknown): unknown {
  const inside = member(state, "_pendingAgentToolRuns");
  return (inside instanceof Map && inside.size > 0 ? replyInside(inside.values() as Iterable<unknown>, rawItem) : undefined)?.reply ?? member(member(state, "_lastTurnResponse"), "responseId");
}

/** What the SDK's adapters write for a reply that got no id. */
const NO_ID = "FAKE_ID";

/** What a call gives to its tool, by value: of its item, or of the SDK's request for an approval. An item can have it in OpenAI's own only. */
export function givenTo(rawItem: unknown): JsonValue {
  const inside = member(rawItem, "arguments") === undefined ? member(member(rawItem, "providerData"), "arguments") : undefined;
  return sentArguments(typeof inside === "string" ? { arguments: inside } : rawItem);
}

/**
 * The `askId` for a request. `callId`: the id of its call. `reply`: the provider's id of the model's reply that asked for it. A
 * request of a hosted MCP server has an id of its own, by which OpenAI decides what runs: it stays as it is.
 */
export function askIdFor(callId: string, rawItem: unknown, reply: unknown): string {
  if (member(rawItem, "type") === "hosted_tool_call") return `approval_${callId}`;
  const name = toolOfRequest(rawItem)?.name ?? "";
  return approvalAskId(callId, {
    pause: typeof reply === "string" && reply !== NO_ID ? reply : "",
    // A call that the question says something more of is another one than the same call without that.
    // The mark holds the fact alone. No tool can have such a name.
    toolName: hidesArguments(rawItem) ? `${name} (not all shown)` : name,
    arguments: sentArguments(rawItem),
  });
}
