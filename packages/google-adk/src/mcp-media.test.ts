/**
 * A picture or a sound in an MCP tool result is a block a client can show. The
 * responses are what @google/adk 2.7.0's MCPToolset passes on from a real MCP
 * server.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, JsonValue, toJsonValue } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";

const TEXT = { type: "text", text: "21 degrees, sunny" };
function content(...parts: JsonValue[]): unknown {
  const n = createAdkNormalizer({ invokeId: "adk" });
  const response: JsonValue = { content: [TEXT, ...parts] };
  const events = n.push(toJsonValue({ invocationId: "inv-1", author: "a", content: { role: "user", parts: [{ functionResponse: { id: "c1", name: "weather", response } }] } }));
  for (const e of events) expect(() => AgEvent.parse(e), JSON.stringify(e)).not.toThrow();
  return Reflect.get(Object(events.find((e) => e.type === "tool.done")), "content");
}

describe("createAdkNormalizer — pictures and sounds in an MCP tool result", () => {
  it("are image and audio blocks", () => {
    expect(content({ type: "image", data: "AAAA", mimeType: "image/png" }, { type: "audio", data: "UklGRg==", mimeType: "audio/wav" })).toEqual([
      TEXT,
      { type: "image", source: { type: "base64", mediaType: "image/png", data: "AAAA" } },
      { type: "audio", source: { type: "base64", mediaType: "audio/wav", data: "UklGRg==" } },
    ]);
  });

  it("keep their annotations and _meta, and any other member right after them", () => {
    expect(content({ type: "image", data: "AAAA", mimeType: "image/png", annotations: { priority: 1 }, _meta: { a: 1 }, extra: 2 })).toEqual([
      TEXT,
      { type: "image", source: { type: "base64", mediaType: "image/png", data: "AAAA" }, annotations: { priority: 1 }, _meta: { a: 1 } },
      { type: "provider-raw", vendor: "google", raw: { extra: 2 } },
    ]);
  });

  it("only when the mimeType is of the part's kind", () => {
    for (const [type, mimeType] of [["image", "text/html"], ["image", "audio/wav"], ["audio", "image/png"], ["image", ""], ["image", "image/"], ["image", "image/png,<script>"], ["image", 'image/png" onload="x']] as const) {
      const part = { type, data: "AAAA", mimeType };
      expect(content(part), mimeType).toEqual([TEXT, { type: "provider-raw", vendor: "google", raw: part }]);
    }
    for (const [type, mimeType] of [["image", "IMAGE/PNG"], ["image", "image/svg+xml"], ["audio", "audio/L16;rate=24000"], ["audio", "audio/L16; codec=pcm; rate=24000"]] as const)
      expect(content({ type, data: "AAAA", mimeType }), mimeType).toEqual([TEXT, { type, source: { type: "base64", mediaType: mimeType, data: "AAAA" } }]);
  });

  it("a part that is not MCP's form, and an embedded resource, stay as they are", () => {
    for (const part of [{ type: "image", data: 5, mimeType: "image/png" }, { type: "image", data: "AAAA" }, { type: "resource", resource: { uri: "file:///a.txt", text: "x" } }] as JsonValue[]) expect(content(part), JSON.stringify(part)).toEqual([TEXT, { type: "provider-raw", vendor: "google", raw: part }]);
  });
});
