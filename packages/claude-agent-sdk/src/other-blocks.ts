/**
 * other-blocks.ts: the blocks and parts that have no mapping of their own in
 * index.ts. A kind that the Anthropic SDK or MCP declares goes out whole, a
 * document, a resource and a link to one as the block AgJSON has for it, and any other kind
 * as a short notice, or with `carryOriginal` as the part itself.
 */
import { AgAnnotations, type AgBlock, AgEmbeddedResource, AgResourceLinkBlock, AgSource, type JsonValue, publicNative, type ReadLimit, unreadBlock } from "@silverprotocol/core";
import { withNamedLinks } from "./named-links.js";
import type { Giver } from "./tool-server.js";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: JsonValue | undefined): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** What `BetaContentBlock` declares and index.ts does not map (@anthropic-ai/sdk 1.21.0). */
export const CARRIED_BLOCKS: ReadonlySet<string> = new Set([
  ...["web_search_tool_result", "web_fetch_tool_result", "advisor_tool_result", "code_execution_tool_result"],
  ...["bash_code_execution_tool_result", "text_editor_code_execution_tool_result", "tool_search_tool_result"],
  ...["container_upload", "fallback", "mcp_tool_listing"],
]);
/** The same for a part of a tool result, and MCP's parts, which Claude Code can hand on. */
export const CARRIED_PARTS: ReadonlySet<string> = new Set(["search_result", "document", "tool_reference", "browser_state", "tool_addition", "tool_removal", "audio", "resource", "resource_link"]);

export interface OtherBlocks {
  /** For a block of an assistant message. */
  block(native: unknown): AgBlock[];
  /** For a part of a tool result, by who gave it. */
  part(native: unknown, giver?: Giver): AgBlock[];
}

interface Schema {
  safeParse(v: unknown): { success: boolean; data?: unknown };
}
const same = (a: unknown, b: unknown): boolean => {
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => same(v, b[i]));
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null || Array.isArray(b)) return a === b;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && same(Reflect.get(a, k), Reflect.get(b, k)));
};
/** Whether a schema takes a value and leaves it as it is. */
const fits = (schema: Schema, v: JsonValue): boolean => {
  const read = schema.safeParse(v);
  return read.success && read.data !== undefined && same(v, read.data);
};
const MEDIA_TYPE = /^[a-z]+\/[\w.+-]+(?: ?; ?[\w-]+=[\w.+-]+)*$/i;
const LINK = AgResourceLinkBlock.shape;
const LINK_MEMBERS: { readonly [k: string]: Schema } = { name: LINK.name, title: LINK.title, description: LINK.description, mimeType: LINK.mimeType, size: LINK.size, annotations: LINK.annotations, _meta: LINK._meta };
const RESOURCE_MEMBERS: { readonly [k: string]: Schema } = { annotations: AgAnnotations, _meta: LINK._meta };

/** Where a document's file is, in AgJSON's words. A text or a list of parts has none, and neither has anything with one more member. */
function documentSource(v: JsonValue | undefined): AgSource | undefined {
  if (!isObject(v)) return undefined;
  const { type, media_type: mediaType, data, url, file_id: fileId, ...rest } = v;
  if (mediaType !== undefined && (typeof mediaType !== "string" || !MEDIA_TYPE.test(mediaType))) return undefined;
  const source = { type, ...(mediaType !== undefined ? { mediaType } : {}), ...(data !== undefined ? { data } : {}), ...(url !== undefined ? { url } : {}), ...(fileId !== undefined ? { fileId } : {}) };
  const read = AgSource.safeParse(source);
  return read.success && Object.keys(rest).length === 0 && same(source, read.data) ? read.data : undefined;
}
const DOCUMENT_MEMBERS: { readonly [k: string]: Schema } = { title: LINK.title };

/** `reduce` takes out what must never be sent; `limitOf` gives the current frame's limit for long texts. */
export function createOtherBlocks(options: { carryOriginal: boolean; carryErrorText: boolean }, reduce: (native: unknown) => JsonValue, limitOf: () => ReadLimit): OtherBlocks {
  // `partial` is only for the notice (SPEC §12): a block that something was taken out of doesn't have it.
  const whole = (native: unknown): AgBlock => ({ type: "provider-raw", vendor: "anthropic", raw: reduce(native) });
  /** Content of another's server that nobody here knows: all of it, less known forms of keys and what stands under a name such as `password`. */
  const cleaned = (native: unknown): AgBlock[] => {
    const raw = publicNative(reduce(native), { carryErrorText: true, limit: limitOf() });
    // One above core's limit is not read, so nothing of it goes out but its kind.
    if (raw === null && native !== null) return other(native);
    return [{ type: "provider-raw", vendor: "anthropic", raw }];
  };
  const kindOf = (native: unknown): unknown => (typeof native === "object" && native !== null ? Reflect.get(native, "type") : undefined);
  const other = (native: unknown): AgBlock[] => [unreadBlock("anthropic", { unit: "part", reason: "unknown", name: kindOf(native), original: native }, { ...options, reduce, limit: limitOf() })];

  /** The block, and after it what the block can't hold, if anything. */
  function typed(native: unknown): AgBlock[] | undefined {
    const part = reduce(native);
    if (!isObject(part)) return undefined;
    const { type, ...members } = part;
    const make = (known: { readonly [k: string]: Schema }, core: (held: Json) => AgBlock): AgBlock[] => {
      const held: { [k: string]: JsonValue } = {};
      const left: { [k: string]: JsonValue } = {};
      for (const [k, v] of Object.entries(members)) {
        const schema = Object.hasOwn(known, k) ? known[k] : undefined;
        (schema !== undefined && fits(schema, v) ? held : left)[k] = v;
      }
      return [core(held), ...(Object.keys(left).length > 0 ? [{ type: "provider-raw" as const, vendor: "anthropic", raw: left }] : [])];
    };
    if (type === "resource_link" && typeof members["uri"] === "string") {
      const uri = members["uri"];
      delete members["uri"];
      return make(LINK_MEMBERS, (held) => AgResourceLinkBlock.parse({ type: "resource-link", uri, ...held }));
    }
    if (type === "document") {
      const source = documentSource(members["source"]);
      if (source === undefined) return undefined;
      delete members["source"];
      return make(DOCUMENT_MEMBERS, ({ title }) => ({ type: "document", source, ...(typeof title === "string" ? { title } : {}) }));
    }
    if (type === "resource") {
      const resource = members["resource"];
      const read = AgEmbeddedResource.safeParse(resource);
      if (!read.success || !same(resource, read.data) || (read.data.mimeType !== undefined && !MEDIA_TYPE.test(read.data.mimeType))) return undefined;
      delete members["resource"];
      return make(RESOURCE_MEMBERS, ({ annotations, _meta }) => ({
        type: "resource",
        resource: read.data,
        ...(annotations !== undefined ? { annotations: AgAnnotations.parse(annotations) } : {}),
        ...(isObject(_meta) ? { _meta: { ..._meta } } : {}),
      }));
    }
    return undefined;
  }

  const is = (kinds: ReadonlySet<string>, native: unknown): boolean => {
    const kind = kindOf(native);
    return typeof kind === "string" && kinds.has(kind);
  };
  return {
    block: (native) => (is(CARRIED_BLOCKS, native) ? [{ type: "provider-raw", vendor: "anthropic", raw: withNamedLinks(reduce(native)) }] : other(native)),
    // What a tool gave is content, also a kind of part that this version doesn't know: the app's own as it is, that of a server
    // it connected without keys. What Claude Code itself fills is told by its kind.
    part(native, giver = "app") {
      const block = typed(native);
      if (block !== undefined) return block;
      if (is(CARRIED_PARTS, native) || giver === "app") return [whole(native)];
      return giver === "built-in" && typeof kindOf(native) === "string" ? other(native) : cleaned(native);
    },
  };
}
