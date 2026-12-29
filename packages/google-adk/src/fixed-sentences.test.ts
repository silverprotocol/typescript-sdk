/**
 * The sentences of ADK that go out as they are. The README lists them; each has to stand in the installed ADK's own code,
 * word for word, or it is no longer ADK's and the list is out of date.
 */
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { failureText } from "./failure-text.js";

const readme = readFileSync(join(import.meta.dirname, "..", "README.md"), "utf8");
const [, list = ""] = /\*\*Sentences of ADK that go out as they are\.\*\*([\s\S]*?)\n> \*\*/.exec(readme) ?? [];
const sentences = [...list.matchAll(/^> - `"([^`]+)"`/gm)].map((found) => found[1] ?? "");

/** The code of the installed ADK, without its source maps. */
const entry = createRequire(import.meta.url).resolve("@google/adk");
const dist = join(entry.slice(0, entry.lastIndexOf(join("@google", "adk"))), "@google", "adk", "dist", "esm");
const code = readdirSync(dist, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".js") && dirname(file) !== ".")
  .map((file) => readFileSync(join(dist, file), "utf8"))
  .join("\n");

describe("the sentences of ADK in the README", () => {
  it("are nine", () => {
    expect(sentences).toHaveLength(9);
  });

  it.each(sentences)("%s: stands in ADK's code, and goes out as it is", (sentence) => {
    // In the one with a number the README has "…" for it.
    for (const piece of sentence.split("…")) expect(code.includes(piece), piece).toBe(true);
    const sent = sentence.replace("…", "5");
    if (!sentence.includes("policy engine")) expect(failureText("request", sent, undefined, false)).toBe(sent);
    expect(failureText("request", `${sent} More.`, undefined, false)).not.toContain(sent);
  });

  it("control: a sentence that ADK does not have is not found", () => {
    expect(code).not.toContain("This tool call requires a confirmation");
  });
});
