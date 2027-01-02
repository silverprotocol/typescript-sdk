/** What stands beside the text of a failed result: core says how its members go out, by their names and values, and what is a file. */
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";

vi.mock("@silverprotocol/core", async (original) => {
  const core = await original<typeof import("@silverprotocol/core")>();
  const publicNames = (members: object, options?: Parameters<typeof core.publicNames>[1]) => {
    const nameOf = core.publicNames(members, options);
    return (name: string) => (name === "before.example" ? `${options?.failure === true ? "after" : "no failure"}.example` : nameOf(name));
  };
  const publicValues = (members: object) => {
    const valueOf = core.publicValues(members);
    return (name: string | number, value: Parameters<typeof valueOf>[1]) => (name === "first-value.example" ? "second-value.example" : valueOf(name, value));
  };
  return { ...core, publicValues, publicNames };
});
const { createOpenaiNormalizer } = await import("./index.js");

type Status = "completed" | "incomplete";
const note = (name: string, signature = "sealed") => ({ "x.example": [{ [name]: 1, encrypted_note: signature }], count: 2 });
const given = (status: Status, data: unknown, hasRun = true) => {
  const rawItem = { type: "function_call_result", callId: "c", name: "t", status, output: [{ type: "input_image", image: "https://a.example/b.png", providerData: data }] };
  const item = { type: "tool_call_output_item", ...(hasRun ? { executionStatus: "executed" } : {}), customData: { structuredContent: data, _meta: { "a.example/x": data } }, rawItem };
  const done = createOpenaiNormalizer({ invokeId: "i" }).push({ type: "run_item_stream_event", name: "tool_output", item } as never).find((e) => e.type === "tool.done");
  if (done?.type !== "tool.done") throw new Error("no result");
  const [picture]: { providerMetadata?: { providerData?: unknown } }[] = JSON.parse(JSON.stringify(done.content));
  return [done.structuredContent, done._meta?.["a.example/x"], picture?.providerMetadata?.providerData];
};

it("the names of its members go out as core says, at every depth, and no member is lost", () => {
  const data = note("before.example");
  const read = note("after.example");
  expect(given("incomplete", data)).toEqual([read, read, read]);
  expect(given("completed", data, false)[0]).toEqual(read);
  expect(given("completed", data)).toEqual([data, data, data]);
});

it("its values go out as core says by their names", () => {
  const data = { deep: [{ "first-value.example": "a", other: "b" }], list: ["first-value.example", "c"] };
  const read = { deep: [{ "first-value.example": "second-value.example", other: "b" }], list: ["first-value.example", "c"] };
  expect(given("incomplete", data)).toEqual([read, read, read]);
  expect(given("completed", data, false)[0]).toEqual(read);
  expect(given("completed", data)).toEqual([data, data, data]);
});

it("ordinary names stay", () => {
  const data = { "https://a.example/b?page=2": 1, "ann@b.example": 2, "src/index.ts:12": 3, constructor: 4, "": 5, author: "Ann", keyboard: "qwerty", max_tokens: 100, primary_key: "id", monkey: "x", tokens: 12 };
  expect(given("incomplete", data)).toEqual([data, data, data]);
});

it.each(["one line", "many lines"])("a file as base64 in %s stays", (form) => {
  let bytes = Buffer.alloc(0);
  for (let n = 0; n < 40; n++) bytes = Buffer.concat([bytes, ...Array.from({ length: 500 }, (_, i) => createHash("sha512").update(`${n} ${i}`).digest())]);
  const text = bytes.toString("base64").replace(/.{76}/g, form === "one line" ? "$&" : "$&\n");
  const data = { report: text, photo: `data:image/png;base64,${text}` };
  expect(given("incomplete", data)).toEqual([data, data, data]);
});
