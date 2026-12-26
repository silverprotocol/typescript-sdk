/**
 * What core's withAtomicPush keeps of an ADK event for a rebuild. Internal to
 * @silverprotocol/google-adk (not part of its package exports).
 */
import type { JsonValue } from "@silverprotocol/core";
import { isJsonObject } from "./json-guards.js";

/** Base64 of three zero bytes: the stand-in for a media part's content. Its
 *  length has no meaning: the facet asks only whether the content is a string.
 *  It is valid, non-empty base64 so that it stays a normal media part. */
export const MEDIA_STAND_IN = "AAAA";

/** The event with {@link MEDIA_STAND_IN} for the content of each media part. The
 *  argument is not changed, and an event without such a part is returned itself.
 *
 *  A Live session is one run, and its speech comes as media parts, so all of it
 *  would stay in memory for as long as the session lasts. A rebuild drops its
 *  output, and the facet reads only that a part holds media, with one exception:
 *  it compares the repeated close of an Interactions response with the first,
 *  media included (interactionsClose). So an event that names an interaction is
 *  kept whole. */
export function withoutMediaContent(native: unknown): unknown {
  if (!isJsonObject(native) || native["interactionId"] !== undefined) return native;
  const content = native["content"];
  if (!isJsonObject(content) || !Array.isArray(content["parts"])) return native;
  let shortened = false;
  const parts = content["parts"].map((part: JsonValue): JsonValue => {
    if (!isJsonObject(part)) return part;
    const media = part["inlineData"];
    if (!isJsonObject(media) || typeof media["data"] !== "string" || media["data"].length <= MEDIA_STAND_IN.length) return part;
    shortened = true;
    return { ...part, inlineData: { ...media, data: MEDIA_STAND_IN } };
  });
  return shortened ? { ...native, content: { ...content, parts } } : native;
}
