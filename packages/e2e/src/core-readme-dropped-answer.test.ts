/** Plays the example of core's README for the input of an answer that no longer counts, as printed. */
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { expect, it } from "vitest";
import { AgEvent, type AgInputStanding, inputStanding, Reducer } from "@silverprotocol/core";

const readme = readFileSync(new URL("../../core/README.md", import.meta.url), "utf8");
const printed = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1] ?? "").filter((code) => code.includes("function turnNotApplied"));

it("ends the input of a dropped answer with one turn that names it", () => {
  expect(printed).toHaveLength(1);
  const code = stripTypeScriptTypes(printed[0]!.replace(/^import .*$/gm, ""));
  const write = new Function(`${code}\nreturn turnNotApplied;`)() as (threadId: string, turnId: string, report: AgInputStanding) => AgEvent[];
  const events = write("chat-1", "t-9", { inputId: "in-2", reportNumber: 3 });
  for (const event of events) expect(AgEvent.safeParse(event).error).toBeUndefined();
  const client = new Reducer();
  for (const event of events.slice(0, 2)) client.push(event);
  expect(inputStanding(client.result(), "in-2")).not.toBe("ended"); // the turn alone doesn't say it
  client.push(events[2]!);
  const result = client.result();
  expect(inputStanding(result, "in-2")).toMatchObject({ standing: "ended" });
  expect(result.turns).toHaveLength(1);
  expect(result.turns[0]).toMatchObject({ turnId: "t-9", inputIds: ["in-2"] });
  expect(JSON.stringify(result.turns[0])).toContain("input_not_applied");
});
