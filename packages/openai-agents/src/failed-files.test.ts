/** A tool's files stay as they are in a result that failed, whatever their kind and size. */
import { expect, it } from "vitest";

import { createOpenaiNormalizer } from "./index.js";

const base64 = (bytes: string): string => Buffer.from(bytes, "latin1").toString("base64");

it.each([
  ["a picture", "image/png", base64("\x89PNG\r\n\x1a\n".repeat(50_000))],
  ["a picture whose kind has a comma", "image/png;from=a,b", base64("\x89PNG\r\n\x1a\n")],
  ["a document", "application/pdf", base64("%PDF-1.7\n\x00\xff".repeat(1_000))],
  ["a long table", "text/csv", base64("Seoul;12;cloudy\n".repeat(400_000))],
])("%s in a failed result", (_, mediaType, data) => {
  const own = { data, mediaType };
  for (const file of mediaType.includes(",") ? [own] : [{ url: `data:${mediaType};base64,${data}` }, own]) {
    const events = createOpenaiNormalizer({ invokeId: "i", carryToolImagesAndFiles: true }).push({
      type: "run_item_stream_event",
      name: "tool_output",
      item: { rawItem: { type: "function_call_result", callId: "c", name: "t", status: "incomplete", output: [{ type: "input_file", file, filename: "a" }] }, executionStatus: "executed" },
    });
    expect(events.find((e) => e.type === "tool.done")).toMatchObject({ outcome: "error", content: [{ type: "file", source: { type: "base64", mediaType, data } }] });
  }
});
