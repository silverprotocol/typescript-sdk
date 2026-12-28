/**
 * An MCP tool's result, as `@ai-sdk/mcp` puts it on a `tool-result` part: one object
 * with a `content` list, and with `structuredContent`, `_meta` and `isError` when the
 * server sent them. Each goes where AgJSON keeps that kind of thing (SPEC §2.1):
 *
 *  - each part of `content` is a block, so a client shows the tool's own text and
 *    pictures, not the object;
 *  - MCP's `structuredContent` is `structuredContent`. With MCP Apps' `_meta.ui` it is
 *    view data, so it rides `uiData` too, as in the openai-agents package;
 *  - `_meta` is the result's `_meta`, unchanged;
 *  - any other member rides `_meta["vercel/mcpResult"]`.
 */
import type { AgBlock, AgMeta, JsonValue, ReadLimit } from "@silverprotocol/core";
import { AgAnnotations, AgEmbeddedResource, AgMeta as Meta, AgResourceLinkBlock, copyJson, readLimit } from "@silverprotocol/core";
import { unreadable } from "./failure-text.js";

type Obj = { [k: string]: JsonValue };
const isObj = (v: JsonValue | undefined): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Members of an MCP result this package does not know. The key is this package's own. */
export const MCP_RESULT_META_KEY = "vercel/mcpResult";

export interface McpResult {
  isError: boolean;
  content: AgBlock[];
  structuredContent?: JsonValue;
  uiData?: JsonValue;
  _meta?: AgMeta;
}

interface Schema<T> {
  readonly validate?: (v: unknown) => boolean;
  safeParse(v: unknown): { success: true; data: T } | { success: false };
}

const same = (a: JsonValue, b: JsonValue): boolean => {
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => same(v, b[i] as JsonValue));
  if (!isObj(a)) return a === b;
  const keys = Object.keys(a);
  return isObj(b) && keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && same(a[k] as JsonValue, b[k] as JsonValue));
};

/**
 * The members of `part` that a block can hold: those whose schema accepts the value
 * and leaves it as it is. The rest comes back as `left` (SPEC §8.0 item 31). A schema's
 * `validate` stops at the first problem, where a parse collects one for each element.
 */
function split(part: Obj, known: { readonly [k: string]: Schema<unknown> }): { fits: Obj; left: Obj } {
  const [fits, left]: [Obj, Obj] = [{}, {}];
  for (const [key, value] of Object.entries(part)) {
    const schema = Object.hasOwn(known, key) ? known[key] : undefined;
    let ok = false;
    if (schema !== undefined && (typeof schema.validate !== "function" || schema.validate(value))) {
      const read = schema.safeParse(value);
      ok = read.success && read.data !== undefined && same(value, read.data as JsonValue);
    }
    if (ok) fits[key] = value;
    else left[key] = value;
  }
  return { fits, left };
}

const LINK = AgResourceLinkBlock.shape;
const LINK_MEMBERS = { name: LINK.name, title: LINK.title, description: LINK.description, mimeType: LINK.mimeType, size: LINK.size, annotations: LINK.annotations, _meta: LINK._meta };
const COMMON_MEMBERS = { annotations: AgAnnotations, _meta: Meta };

const raw = (value: JsonValue): AgBlock => ({ type: "provider-raw", vendor: "vercel", raw: value });

/**
 * Whether a media type is well formed, with or without parameters (`audio/L16;rate=24000`), and of the part's own
 * kind where the part has one. A client can build a data URL from a block's media type, so an "image" that says
 * `text/html` must not become a picture. The google-adk package has the same rule for pictures and sounds.
 */
const isMediaType = (kind: "image" | "audio" | undefined, mimeType: string): boolean =>
  (kind === undefined || mimeType.toLowerCase().startsWith(`${kind}/`)) && /^[a-z]+\/[\w.+-]+(?: ?; ?[\w-]+=[\w.+-]+)*$/i.test(mimeType);

/** A block of a kind AgJSON has, then one `provider-raw` block with what it can't hold, if anything. */
function blocksOf(part: JsonValue, carryErrorText: boolean, limit: ReadLimit): AgBlock[] {
  if (!isObj(part)) return [raw(unreadable(part, carryErrorText, limit))];
  const { type, ...members } = part;
  const make = (core: AgBlock, rest: Obj, known: { readonly [k: string]: Schema<unknown> }): AgBlock[] => {
    const { fits, left } = split(rest, known);
    return [{ ...core, ...fits } as AgBlock, ...(Object.keys(left).length > 0 ? [raw(left)] : [])];
  };
  if (type === "text" && typeof members["text"] === "string") {
    const { text, ...rest } = members;
    return make({ type: "text", text: text as string }, rest, COMMON_MEMBERS);
  }
  if ((type === "image" || type === "audio") && typeof members["data"] === "string" && typeof members["mimeType"] === "string" && isMediaType(type, members["mimeType"])) {
    const { data, mimeType, ...rest } = members;
    return make({ type, source: { type: "base64", mediaType: mimeType as string, data: data as string } }, rest, COMMON_MEMBERS);
  }
  if (type === "resource_link" && typeof members["uri"] === "string") {
    const { uri, ...rest } = members;
    return make({ type: "resource-link", uri: uri as string }, rest, LINK_MEMBERS);
  }
  if (type === "resource" && isObj(members["resource"])) {
    const { resource, ...rest } = members;
    const read = AgEmbeddedResource.safeParse(resource);
    if (read.success && same(resource as JsonValue, read.data as JsonValue) && (read.data.mimeType === undefined || isMediaType(undefined, read.data.mimeType))) return make({ type: "resource", resource: read.data }, rest, COMMON_MEMBERS);
  }
  return [raw(unreadable(part, carryErrorText, limit))];
}

/** Whether `output` is an MCP result that says that the tool failed. */
export const isFailedMcpResult = (output: JsonValue): boolean => isObj(output) && Array.isArray(output["content"]) && output["isError"] === true;

/** `output` read as an MCP result, or undefined when it has no `content` list. The caller knows that it came from an MCP client.
 *  Once for each event: its parts share one limit for long texts. */
export function readMcpResult(output: JsonValue, carryErrorText: boolean): McpResult | undefined {
  if (!isObj(output) || !Array.isArray(output["content"])) return undefined;
  const { content, structuredContent, _meta, isError, ...rest } = output;
  const meta = isObj(_meta) ? _meta : undefined;
  const left: Obj = { ...rest, ...(_meta !== undefined && meta === undefined ? { _meta } : {}), ...(isError !== undefined && typeof isError !== "boolean" ? { isError } : {}) };
  const limit = readLimit();
  const own: Obj = Object.keys(left).length > 0 ? { [MCP_RESULT_META_KEY]: left } : {};
  return {
    isError: isError === true,
    content: (content as JsonValue[]).flatMap((part) => blocksOf(part, carryErrorText, limit)),
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    // A copy: the two reach different readers, and one that changes its own must not change the other's.
    ...(structuredContent !== undefined && meta?.["ui"] !== undefined ? { uiData: copyJson(structuredContent) } : {}),
    ...(meta !== undefined || Object.keys(own).length > 0 ? { _meta: { ...meta, ...own } } : {}),
  };
}
