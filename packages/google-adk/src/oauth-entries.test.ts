/**
 * The entries under ADK's two OAuth-flow keys are in no event, wherever an ADK
 * event holds them. The places come from the list of members that the fixture gate
 * compares with ADK's own types (sdk-surface.json), so a member that ADK adds is
 * tried here as soon as it is on that list.
 */
import { readFileSync } from "node:fs";
import { AgEvent, type JsonValue, reduce } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const PLANTED = "PLANTEDENTRY";
const ENTRIES: Obj = { "adk_oauth_state:x": PLANTED, "adk_oauth_credential:y": { token: PLANTED }, keep: "KEPT" };
/** The entries as a value itself, inside a list, and a level down. */
const FORMS: JsonValue[] = [ENTRIES, [ENTRIES], { inner: { list: [ENTRIES] } }];

const surface = JSON.parse(readFileSync(new URL("../sdk-surface.json", import.meta.url), "utf8")) as { sections: { [s: string]: { members: Obj } } };
const ACTIONS = ["stateDelta", "artifactDelta", "requestedAuthConfigs", "requestedToolConfirmations", "agentState", "compaction", "renderUiWidgets", "route"];
const membersOf = (section: string): string[] => [...new Set([...Object.keys(surface.sections[section]?.members ?? {}), ...(section === "eventActions" ? ACTIONS : [])])];
/** Shared state: spec §8.0 item 28 (b) reaches an entry by its own name only, not inside another entry's value. */
const nestedInState = (place: string, v: JsonValue): boolean => (place === "actions.stateDelta" && v !== ENTRIES) || place === "actions.stateDelta, by call";

const ev = (extra: Obj): Obj => ({ invocationId: "inv", author: "agent", ...extra });
const part = (p: JsonValue, role = "model", extra: Obj = {}): Obj => ev({ content: { role, parts: [p] }, ...extra });
const call = part({ functionCall: { id: "c1", name: "look", args: {} } });
const result = (response: JsonValue, id: Obj = { id: "c1" }): Obj => part({ functionResponse: { ...id, name: "look", response } }, "user");
const snake = (k: string): string => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

const places = (v: JsonValue): Array<[string, Obj[]]> => [
  ...membersOf("eventField").flatMap((k): Array<[string, Obj[]]> => [[`event.${k}`, [ev({ [k]: v })]], [`event.${snake(k)}, beside a text`, [part({ text: "Hi." }, "model", { [snake(k)]: v })]]]),
  ...membersOf("eventActions").map((k): [string, Obj[]] => [`actions.${k}`, [call, ev({ actions: { [k]: v } })]]),
  ...membersOf("eventActions").map((k): [string, Obj[]] => [`actions.${k}, by call`, [call, ev({ actions: { [k]: { c1: v } } })]]),
  ...membersOf("partKind").flatMap((k): Array<[string, Obj[]]> => [[`part.${k}`, [part({ [k]: v })]], [`part.${k}, inside`, [part({ [k]: { id: "c1", name: "look", data: v, args: v, response: v, code: v, output: v } })]]]),
  ["a field no version has", [ev({ aFutureField: v })]],
  ["a part no version has", [part({ aFuturePart: v })]],
  ["a call's arguments", [part({ functionCall: { id: "c1", name: "look", args: { v } } })]],
  ["a result", [call, result({ v })]],
  ["a result that answers no open call", [result({ v }, { id: "other" })]],
  ["a result without an id", [result({ v }, {})]],
  ["a failed result", [call, result({ error: { message: "m", v } })]],
  ["an MCP result", [call, result({ content: [{ type: "text", text: "a", _meta: { v } }], structuredContent: { v }, _meta: { v } })]],
  ["an MCP error", [call, result({ isError: true, content: [], structuredContent: { v } })]],
  ["a request for input", [part({ functionCall: { id: "q", name: "adk_request_input", args: { interruptId: "q", message: "m", payload: v } } }, "model", { longRunningToolIds: ["q"] })]],
  ["a request to confirm", [part({ functionCall: { id: "q", name: "adk_request_confirmation", args: { originalFunctionCall: { id: "c1", name: "look", args: { v } }, toolConfirmation: { hint: "h", confirmed: false, payload: v } } } }, "model", { longRunningToolIds: ["q"] })]],
  ["a node's output, and ADK's text of it", [part({ text: JSON.stringify(v) }, "model", { output: v })]],
  ["the event of a finished turn's node", [part({ text: "Done." }, "model", { turnComplete: true, finishReason: "STOP" }), ev({ output: v, customMetadata: { v } })]],
  ["an event that is not an ADK event", [{ author: "x", v }]],
];

describe("the entries under ADK's OAuth-flow keys", () => {
  it.each(FORMS.map((v, i) => [["alone", "in a list", "deeper"][i]!, v] as const))("%s: are in no event and in no stored message, wherever they stand", (_label, v) => {
    for (const [place, natives] of places(v).filter(([p]) => !nestedInState(p, v))) {
      for (const hostCompletion of [false, true]) {
        const n = createAdkNormalizer({ invokeId: "i", hostCompletion });
        const out = [...natives.flatMap((e) => n.push(structuredClone(e))), ...(hostCompletion ? n.push({ type: "__host_complete__" }) : []), ...n.flush()];
        const wire = JSON.stringify([out, reduce(out).result]);
        expect(wire, place).not.toContain(PLANTED);
        expect(wire, place).not.toContain("adk_oauth_");
        expect(wire, `${place}: the event is not lost`).not.toContain("normalizer error");
        for (const e of out) expect(AgEvent.safeParse(e).success, `${place} ${e.type}`).toBe(true);
      }
    }
  });

  it("only these go: what stands beside them stays, and so does a key that is only like them", () => {
    const n = createAdkNormalizer({ invokeId: "i" });
    const like: Obj = { adk_oauth_state: "a", "my_adk_oauth_state:x": "b", adk_oauth_credentials: "c" };
    const out = [call, result({ ...ENTRIES, ...like })].flatMap((e) => n.push(e));
    expect(out.find((e) => e.type === "tool.done")).toMatchObject({ content: [{ type: "data", data: { keep: "KEPT", ...like } }] });
  });
});
