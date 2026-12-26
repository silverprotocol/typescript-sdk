/**
 * What the census reads of an OpenAI Agents SDK recording whose model is not on
 * the Responses API (Chat Completions, or a model through the AI SDK adapter).
 *
 * The SDK then sends each provider frame twice: as it came, and as an event of the
 * SDK's own. The facet maps the SDK's events, and takes only the finish reason from
 * a frame, so the frames are left out here. openai-record.test.ts lists every kind
 * of frame, and every member of a Chat Completions chunk, that the recordings hold:
 * a new one fails there and gets looked at. When the facet starts to read another
 * member of a frame, the frames come back into the census in the same commit.
 *
 * The SDK's message, reasoning and call items get a name of their own, because a
 * reason to leave out a member of these is no reason on the Responses API.
 */
import type { JsonValue } from "@silverprotocol/core";

type Obj = { [k: string]: JsonValue };
const isObject = (v: JsonValue | undefined): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

const rawData = (event: JsonValue): Obj | undefined => (isObject(event) && event["type"] === "raw_model_stream_event" && isObject(event["data"]) ? event["data"] : undefined);

/** A provider frame that is not a Responses API event. */
export function otherApiFrame(event: JsonValue): Obj | undefined {
  const data = rawData(event);
  const frame = data?.["type"] === "model" ? data["event"] : undefined;
  return isObject(frame) && !(typeof frame["type"] === "string" && frame["type"].startsWith("response.")) ? frame : undefined;
}

const OWN_ITEMS = new Set<JsonValue | undefined>(["message", "reasoning", "function_call"]);

export function openaiCensusEvents(native: readonly JsonValue[]): JsonValue[] {
  if (!native.some((e) => otherApiFrame(e) !== undefined)) return [...native];
  return native.map((event) => {
    if (!isObject(event)) return event;
    const data = rawData(event);
    if (data !== undefined) {
      // `providerData` on the SDK's own event is the same chunk once more.
      const { event: _frame, providerData: _chunk, toolInput: _input, delta, response, ...rest } = data;
      const out: Obj = { ...rest };
      if (delta !== undefined && delta !== "") out["delta"] = delta;
      if (isObject(response)) {
        const { output, ...other } = response;
        out["response"] = { ...other, ...(output !== undefined ? { otherApiOutput: output } : {}) };
      }
      return { ...event, data: out };
    }
    const item = event["item"];
    if (isObject(item) && isObject(item["rawItem"]) && OWN_ITEMS.has(item["rawItem"]["type"])) {
      const { rawItem, ...rest } = item;
      return { ...event, item: { ...rest, otherApiItem: rawItem } };
    }
    return event;
  });
}
