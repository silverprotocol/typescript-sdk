// A person's files: pictures, PDF and text reach Claude, and what doesn't gets the reason that is true.
import type { AgMessage, JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createClaudeInput } from "./index.js";

const converter = createClaudeInput();
const base64 = (v: string | Uint8Array): string => Buffer.from(v).toString("base64");
function read(type: "file" | "document" | "image", mediaType: string, data: string, name?: string): { content: unknown; left: string[] } {
  const source = { type: "base64" as const, mediaType, data };
  const block: AgMessage["content"][number] = type === "file" ? { type, source, ...(name !== undefined ? { filename: name } : {}) } : type === "document" ? { type, source, ...(name !== undefined ? { title: name } : {}) } : { type, source };
  const { native, notApplied } = converter.messages([{ id: "u1", role: "user", content: [block] }]);
  return { content: native[0]?.message.content[0], left: notApplied.map(({ reason }) => reason) };
}
const text = (data: string, title?: string): JsonValue => ({ type: "document", source: { type: "text", media_type: "text/plain", data }, ...(title !== undefined ? { title } : {}) });

describe("a file of a person", () => {
  it.each(["text/plain", "text/csv", "text/markdown", "TEXT/PLAIN; charset=UTF-8", "application/json", "application/ld+json", "application/xml", "image/svg+xml"])("%s is a text", (mediaType) => {
    expect(read("file", mediaType, base64("naïve,1\n"), "a.csv")).toEqual({ content: text("naïve,1\n", "a.csv"), left: [] });
    expect(read("document", mediaType, base64("x"))).toEqual({ content: text("x"), left: [] });
  });
  it("is read by the encoding that its type names, and never with a wrong letter in it", () => {
    const latin = base64(new Uint8Array([0x6e, 0x61, 0xef, 0x76, 0x65]));
    expect(read("file", "text/plain; charset=iso-8859-1", latin).content).toEqual(text("naïve"));
    for (const mediaType of ["text/plain", "text/plain; charset=no-such-one"]) expect(read("file", mediaType, latin)).toMatchObject({ content: undefined, left: [expect.stringContaining("no text in its encoding"), expect.anything()] });
  });
  it("without a word in it is left out as empty", () => {
    expect(read("file", "text/plain", base64(" \n")).left[0]).toContain("Nothing");
  });
  it("a picture that is sent as a file is a picture, and a PDF stays a PDF", () => {
    expect(read("file", "image/png", "AAAA", "a.png").content).toEqual({ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } });
    expect(read("file", "application/pdf", "AAAA", "a.pdf").content).toEqual({ type: "document", source: { type: "base64", media_type: "application/pdf", data: "AAAA" }, title: "a.pdf" });
  });
  it("of another kind is left out, and the reason says what Claude reads", () => {
    for (const mediaType of ["application/zip", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "image/tiff", "video/mp4"]) expect(read("file", mediaType, "AAAA")).toMatchObject({ content: undefined, left: ["Claude reads PDF, text and pictures.", expect.anything()] });
    expect(read("image", "image/tiff", "AAAA").left[0]).toContain("PNG");
  });
});
