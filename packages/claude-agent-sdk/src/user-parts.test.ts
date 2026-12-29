// A message that Claude Code writes in the user's place: parts of kinds that this version knows go out, any other is a notice.
import { AgEvent, type JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { type ClaudeNormalizerOptions, createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const said = (content: JsonValue, more: Json = {}): Json => ({ type: "user", uuid: "u1", session_id: "s1", parent_tool_use_id: null, message: { role: "user", content }, ...more });
const run = (frame: Json, options: ClaudeNormalizerOptions = {}) => {
  const n = createClaudeNormalizer({ invokeId: "i", ...options });
  const evs = [...n.push(frame), ...n.flush()];
  for (const e of evs) expect(AgEvent.safeParse(e).success, JSON.stringify(e)).toBe(true);
  return evs;
};
const image: Json = { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } };
const fresh: Json = { type: "zz_new", tool_use_id: "c1", content: "SECRET", more: { deep: "SECRET" } };

describe("a message in the user's place", () => {
  it("tells of a part that this version doesn't know only its kind", () => {
    const parts = [{ type: "text", text: "hello" }, fresh, image];
    for (const evs of [run(said(parts)), run(said(parts, { isSynthetic: true }))]) {
      expect(JSON.stringify(evs)).not.toContain("SECRET");
      expect(evs.filter((e) => e.type === "ext.anthropic.unparsed")).toMatchObject([{ unit: "part", reason: "unknown", name: "zz_new" }]);
    }
    expect(JSON.stringify(run(said(parts)).find((e) => e.type === "ext.anthropic.frame"))).toContain('"image/png"');
  });
  it("and of one that is no part, that it can't be read", () => {
    const evs = run(said(["SECRET", 5, { text: "SECRET" }]));
    expect(JSON.stringify(evs)).not.toContain("SECRET");
    expect(evs.filter((e) => e.type === "ext.anthropic.unparsed").map((e) => ("reason" in e ? e.reason : ""))).toEqual(["malformed", "malformed", "malformed"]);
  });
  it("and nothing of one that holds nothing where a part belongs", () => {
    expect(JSON.stringify(run(said([null, "SECRET"])))).not.toContain("SECRET");
  });
  it("shows it on request", () => {
    expect(JSON.stringify(run(said([fresh]), { carryOriginal: true }))).toContain("SECRET");
  });
  it("beside a tool's result, too", () => {
    expect(JSON.stringify(run(said([{ type: "tool_result", tool_use_id: "t1", content: "ok" }, fresh])))).not.toContain("SECRET");
  });
});
