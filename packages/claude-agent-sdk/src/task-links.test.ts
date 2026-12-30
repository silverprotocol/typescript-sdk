// The files that a tool gave by reference after it had gone on in the background, as the live event of the notice has them.
import { describe, expect, it } from "vitest";
import { createClaudeNormalizer } from "./index.js";

const uri = "https://joe:PLANTED-LOGIN@files.example/a.pdf";
const notice = (status: string): string => {
  const n = createClaudeNormalizer({ invokeId: "i" });
  return JSON.stringify([...n.push({ type: "system", subtype: "task_notification", uuid: "u1", session_id: "s1", task_id: "k1", tool_use_id: "t1", status, output_file: "", summary: "Done", resource_links: [{ uri, name: "a" }] }), ...n.flush()]);
};

describe("a link in the notice of a background tool", () => {
  it.each(["failed", "stopped", "killed"])("has no login where the work did not end well: %s", (status) => {
    expect(notice(status)).not.toContain("PLANTED-LOGIN");
    expect(notice(status)).toContain("files.example/a.pdf");
  });
  it("stays as it came where it did", () => expect(notice("completed")).toContain(uri));
});
