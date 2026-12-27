// Claude Code turns the `resource` parts of an MCP tool's result into text
// before the SDK's messages have them. The recordings are scripted runs.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { JsonValue } from "@silverprotocol/core";

const done = (name: string) => {
  const frames = JsonValue.array().parse(JSON.parse(readFileSync(new URL(`../fixtures/claude-resource/${name}.native.json`, import.meta.url), "utf8")));
  const n = createClaudeNormalizer({ invokeId: "resource" });
  return [...frames.flatMap((f) => n.push(f)), ...n.flush()].flatMap((e) => (e.type === "tool.done" ? [e] : []));
};

describe("an MCP resource in a tool result", () => {
  it("a text resource arrives as text that names it", () => {
    expect(done("resource-text")).toEqual([
      expect.objectContaining({ outcome: "ok", content: [{ type: "text", text: "[Resource from shop at docs://shop/terms] Returns within 30 days." }] }),
    ]);
  });

  it("beside a text and a link: three texts, and the link once more on `_meta`", () => {
    const [result] = done("resource-and-link");
    expect(result?.content).toEqual(["See the terms.", "[Resource from shop at docs://shop/terms] Returns within 30 days.", "[Resource link: more] docs://shop/more"].map((text) => ({ type: "text", text })));
    expect(result?._meta).toMatchObject({ "anthropic/resourceLinks": [{ uri: "docs://shop/more", name: "more", mimeType: "text/plain" }] });
  });
});
