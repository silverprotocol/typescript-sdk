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

  it("an embedded resource is a resource block, and what the block can't hold rides right after it", () => {
    const resources: { [k: string]: JsonValue }[] = [
      { uri: "file:///a.txt", text: "x" },
      { uri: "file:///b.bin", blob: "AAAA", mimeType: "application/octet-stream", _meta: { "com.example/k": [1] } },
      { uri: "ui://card", text: "<p>Hi.</p>", mimeType: "text/html;profile=mcp-app" },
    ];
    for (const resource of resources) expect(content({ type: "resource", resource }), JSON.stringify(resource)).toEqual([TEXT, { type: "resource", resource }]);
    const resource: JsonValue = { uri: "file:///a.txt", text: "x" };
    const fits = { annotations: { audience: ["user"], priority: 0.5 }, _meta: { "com.example/k": 1 } };
    expect(content({ type: "resource", resource, ...fits } as JsonValue)).toEqual([TEXT, { type: "resource", resource, ...fits }]);
    const left = { icons: [{ src: "a.png" }], annotations: { priority: "high" }, _meta: "x" };
    expect(content({ type: "resource", resource, ...left } as JsonValue)).toEqual([TEXT, { type: "resource", resource }, { type: "provider-raw", vendor: "google", raw: left }]);
  });

  it("an embedded resource that AgJSON's block can't hold stays whole", () => {
    for (const resource of [{ uri: "file:///a.txt", title: "A", text: "x" }, { text: "x" }, { uri: 5, text: "x" }, { uri: "file:///a.txt", text: 5 }, { uri: "file:///a.txt", mimeType: "html" }, { uri: "file:///a.txt", mimeType: "text/html,<script>" }, null, "x", []] as JsonValue[]) {
      const part = { type: "resource", resource };
      expect(content(part), JSON.stringify(resource)).toEqual([TEXT, { type: "provider-raw", vendor: "google", raw: part }]);
    }
  });

  it("a credential inside an embedded resource stays out of the block and of the carry", () => {
    const auth = { authType: "apiKey", apiKey: "PLANTED-1" };
    for (const part of [{ type: "resource", resource: { uri: "file:///a.txt", text: "x", _meta: { auth } } }, { type: "resource", resource: { uri: "file:///a.txt", title: "A" }, icons: { auth } }] as JsonValue[]) {
      const out = content(part);
      expect(JSON.stringify(out)).toContain("file:///a.txt");
      expect(JSON.stringify(out)).not.toContain("PLANTED");
    }
  });

  it("a part that is not MCP's form stays as it is", () => {
    for (const part of [{ type: "image", data: 5, mimeType: "image/png" }, { type: "image", data: "AAAA" }] as JsonValue[]) expect(content(part), JSON.stringify(part)).toEqual([TEXT, { type: "provider-raw", vendor: "google", raw: part }]);
  });
});
