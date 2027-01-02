// A file in the failed result of a tool. What core takes out of an address or a text is tested in core.
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { createVercelNormalizer } from "./index.js";

/** As good as random, and the same each time. */
const bytes = (name: string, n: number) => Buffer.concat(Array.from({ length: Math.ceil(n / 32) }, (_, i) => createHash("sha256").update(`${name}${i}`).digest())).subarray(0, n);
const FILES = ["a", "b", "c", "d", "e", "f"].map((name) => bytes(name, 300_000));
const inLines = (text: string) => text.replace(/.{76}/g, "$&\n");
const FORMS: [string, (file: Buffer) => string][] = [
  ["an address", (f) => `data:image/png;base64,${f.toString("base64")}`],
  ["an address in the web's letters", (f) => `data:image/png;base64,${f.toString("base64url")}`],
  ["an address in lines", (f) => `data:image/png;base64,${inLines(f.toString("base64"))}`],
  ["the bytes alone", (f) => f.toString("base64")],
  ["the bytes in the web's letters", (f) => f.toString("base64url")],
  ["the bytes in lines", (f) => inLines(f.toString("base64"))],
];
const call = { toolCallId: "c", toolName: "t", input: {} };
const mcp = { ...call, dynamic: true, toolMetadata: { clientName: "m" } };
const provider = { ...call, providerExecuted: true };
const RESULTS: [string, object, (file: string) => object][] = [
  ["a tool server's", mcp, (x) => ({ isError: true, content: [{ type: "text", text: "down" }], structuredContent: { x } })],
  ["a program's", provider, (x) => ({ return_code: 1, stderr: "down", x })],
  ["a provider's", provider, (x) => ({ type: "x_error", x })],
];
/** Without an address in front, core reads these as a text in a provider's own failure. */
const isText = (of: string, form: string) => of === "a provider's" && form === "the bytes in the web's letters";
it.each(RESULTS.flatMap(([of, from, output]) => FORMS.filter(([form]) => !isText(of, form)).map(([form, text]) => [`${of}: ${form}`, from, output, text] as const)))("a file stays whole in %s", (_name, from, output, text) => {
  for (const file of FILES) {
    const n = createVercelNormalizer({ carryErrorText: true });
    const parts = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, { type: "tool-call", ...from }, { type: "tool-result", ...from, output: output(text(file)) }];
    const done = parts.flatMap((p) => n.push(p as { type: string })).find((e) => e.type === "tool.done");
    expect(JSON.stringify(done).includes(JSON.stringify(text(file)).slice(1, -1))).toBe(true);
  }
});
