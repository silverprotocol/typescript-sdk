// Which names count as a file of Claude Code's own work, and that a long text takes no longer than its length asks for.
import { describe, expect, it } from "vitest";
import { namesOwnFile } from "./own-file.js";

const ID = "0a1b2c3d-0a1b-4c3d-8e9f-0a1b2c3d4e5f";
/** The same names as one pattern. It is right for short texts, and too slow for long ones. */
const PATTERN = /[\\/]tasks[\\/]+[\w-]+\.output\b|(?:\bagent-[\w-]+|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl\b/;

describe("a file of Claude Code's own work", () => {
  it.each(["/tmp/tasks/a1.output", "C:\\\\tasks\\\\a1.output", "cat /x/tasks//a_b-c.output; ls", "agent-a1.jsonl", "/p/agent-a1.jsonl", "my-agent-a1.jsonl", `${ID}.jsonl`, `/p/${ID}.jsonl"`, `x-${ID}.jsonl`, `a.jsonl ${ID}.jsonl`])("%s is one", (text) => {
    expect([namesOwnFile(text), PATTERN.test(text)]).toEqual([true, true]);
  });
  it.each(["", "tasks/a1.output", "/tasks/.output", "/tasks/a1.outputs", "/mytasks/a1.output", "/tasks/a/b.output", "agent-.jsonl", "agent-a1.jsonl5", "myagent-a1.jsonl", "agent-a.b.jsonl", `${ID.slice(1)}.jsonl`, `f${ID}.jsonl`, `${ID.toUpperCase()}.jsonl`, "notes.jsonl"])("%s is none", (text) => {
    expect([namesOwnFile(text), PATTERN.test(text)]).toEqual([false, false]);
  });
  it("says what the pattern says, for many texts put together from pieces", () => {
    const pieces = ["/", "\\", "tasks", "/tasks/", "a", "_", "-", "0", "é", " ", ".", "\n", "agent-", "agent", ".output", ".jsonl", ".outputs", ".jsonl2", ".jsonl-", ID, ID.slice(1), ID.toUpperCase()];
    let seed = 7;
    const next = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
    let found = 0;
    for (let i = 0; i < 100_000; i++) {
      const text = Array.from({ length: 1 + next(8) }, () => pieces[next(pieces.length)]).join("");
      const said = namesOwnFile(text);
      if (said !== PATTERN.test(text)) expect.fail(JSON.stringify(text));
      if (said) found++;
    }
    expect(found).toBeGreaterThan(500);
  });
  it("1 MB of anything is read in a moment", () => {
    const noise = new Uint8Array(750_000).map((_, i) => (i * 7919 + (i >> 3) * 104729) % 256);
    const texts = [Buffer.from(noise).toString("base64"), ...["a", "agent-", "-agent-", "/tasks/", "/", "/tasks/a.outpu", "agent-.jsonl", ".jsonl", ".output", `${ID}-`].map((p) => p.repeat(Math.ceil(1e6 / p.length))), `${"a".repeat(1e6)}.jsonl`, `${"/".repeat(1e6)}x.output`];
    const start = performance.now();
    for (const text of texts) expect(namesOwnFile(text)).toBe(false);
    expect(performance.now() - start).toBeLessThan(20_000);
  });
});
