import { describe, expect, it } from "vitest";
import type { JsonValue } from "@silverprotocol/core";
import { AUDIO_ELIDED_PREFIX, REDACTED, REDACTED_PATH, redactNative } from "./redact.js";

describe("redactNative", () => {
  const headers = {
    "openai-organization": "some-org",
    "OpenAI-Project": "proj_abc",
    "set-cookie": "__cf_bm=x",
    "x-request-id": "req_123",
    "content-type": "text/event-stream",
  };

  it("replaces the values of account-identifying keys at any depth, case-insensitively, and keeps every key", () => {
    const native: JsonValue = [{ type: "finish-step", response: { id: "resp_1", headers } }, { type: "finish" }];
    const out = redactNative(native) as Array<{ response?: { headers: Record<string, string> } }>;
    expect(out[0]?.response?.headers).toEqual({
      "openai-organization": REDACTED,
      "OpenAI-Project": REDACTED,
      "set-cookie": REDACTED,
      "x-request-id": "req_123",
      "content-type": "text/event-stream",
    });
    expect(out[1]).toEqual({ type: "finish" });
  });

  it("does not mutate its input, and is idempotent", () => {
    const native: JsonValue = { response: { headers } };
    const once = redactNative(native);
    expect((native as { response: { headers: Record<string, string> } }).response.headers["openai-organization"]).toBe("some-org");
    expect(redactNative(once)).toEqual(once);
  });

  it("a key named __proto__ stays an own data key (its value redacted-walked), never a prototype, never dropped", () => {
    const native = JSON.parse('{"headers":{"__proto__":{"Authorization":"Bearer live","keep":1},"x-request-id":"r"},"__proto__":"str"}') as JsonValue;
    const out = redactNative(native) as Record<string, unknown>;
    const headers = out["headers"] as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(headers)).toBe(Object.prototype);
    expect(Object.hasOwn(out, "__proto__")).toBe(true);
    expect(Object.hasOwn(headers, "__proto__")).toBe(true);
    expect(JSON.parse(JSON.stringify(out))).toEqual(JSON.parse('{"headers":{"__proto__":{"Authorization":"<redacted>","keep":1},"x-request-id":"r"},"__proto__":"str"}'));
    expect(JSON.stringify(out)).not.toContain("Bearer live");
  });

  it("replaces every string under a local-path key (claude init cwd, original_cwd and memory_paths, a task's output file) and keeps the structure", () => {
    const init: JsonValue = {
      type: "system",
      subtype: "init",
      cwd: "/Users/someone/work/repo",
      original_cwd: "/Users/someone/work/repo/sub",
      memory_paths: { auto: "/Users/someone/.claude/projects/-Users-someone-work-repo/memory/" },
      tools: ["Task"],
    };
    expect(redactNative(init)).toEqual({ type: "system", subtype: "init", cwd: REDACTED_PATH, original_cwd: REDACTED_PATH, memory_paths: { auto: REDACTED_PATH }, tools: ["Task"] });
    // additional_directories (0.3.304) echoes the additionalDirectories option: every
    // string leaf is a host path, and the array keeps its length and order.
    const dirs: JsonValue = { type: "system", subtype: "init", additional_directories: ["/Users/someone/a", "/Users/someone/b"] };
    expect(redactNative(dirs)).toEqual({ type: "system", subtype: "init", additional_directories: [REDACTED_PATH, REDACTED_PATH] });
    expect(redactNative({ additional_directories: [] })).toEqual({ additional_directories: [] });
    const note: JsonValue = { type: "system", subtype: "task_notification", output_file: "/private/tmp/x/tasks/a1", status: "completed" };
    expect(redactNative(note)).toEqual({ type: "system", subtype: "task_notification", output_file: REDACTED_PATH, status: "completed" });
    const result: JsonValue = { type: "user", tool_use_result: { status: "async_launched", outputFile: "/private/tmp/x/tasks/a2", isAsync: true } };
    expect(redactNative(result)).toEqual({ type: "user", tool_use_result: { status: "async_launched", outputFile: REDACTED_PATH, isAsync: true } });
    expect(redactNative(redactNative(init))).toEqual(redactNative(init));
  });

  it("redacts a Gemini Live session resumption handle", () => {
    const ev: JsonValue = { liveSessionResumptionUpdate: { newHandle: "Cj4KNzBh-session-token", resumable: true } };
    expect(redactNative(ev)).toEqual({ liveSessionResumptionUpdate: { newHandle: REDACTED, resumable: true } });
  });

  it("elides an audio payload's bytes (keeps its size and mimeType), and leaves text and non-audio inlineData alone", () => {
    const ev: JsonValue = {
      content: {
        parts: [
          { inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAECAwQF" } },
          { inlineData: { mimeType: "image/png", data: "iVBORw0K" } },
          { text: "hello" },
        ],
      },
      outputTranscription: { text: "hello" },
    };
    const out = redactNative(ev) as { content: { parts: Array<{ inlineData?: { mimeType: string; data: string } }> } };
    expect(out.content.parts[0]?.inlineData).toEqual({ mimeType: "audio/pcm;rate=24000", data: `${AUDIO_ELIDED_PREFIX}8 chars>` });
    expect(out.content.parts[1]?.inlineData?.data).toBe("iVBORw0K");
    expect(JSON.stringify(redactNative(ev))).toBe(JSON.stringify(redactNative(redactNative(ev)))); // idempotent
  });

  it("leaves scalars and non-matching trees byte-identical", () => {
    const native: JsonValue = [1, "a", null, true, { type: "text-delta", text: "authorization is a word" }];
    expect(JSON.stringify(redactNative(native))).toBe(JSON.stringify(native));
  });

  it("replaces a local path inside running text, and nothing else of the text", () => {
    const text = (path: string) => `Output is being written to: ${path}. Use "${path}" to read it.`;
    for (const path of ["/private/tmp/claude-501/-Users-someone-app/4f/tasks/b0.output", "/tmp/claude-1000/x/tasks/b0.output", "/Users/someone/app/a.txt", "/home/someone/app/a.txt", "C:\\Users\\someone\\a.txt", "/private/var/folders/ab/cd/T/x.log"]) {
      expect(redactNative([{ type: "tool_result", content: text(path) }]), path).toEqual([{ type: "tool_result", content: text(REDACTED_PATH) }]);
      expect(JSON.stringify(redactNative(text(path)))).not.toContain("someone");
    }
    for (const kept of ["https://example.com/Users/", "https://example.com/homepage/x", "a /tmp/other/file", "/usr/bin/node", "either/or", "GET /users/42"]) expect(redactNative(kept)).toBe(kept);
    // Accepted: a web address with /home/ in its path looks like a home directory.
    expect(redactNative("see https://example.com/home/news.html.")).toBe(`see https://example.com${REDACTED_PATH}.`);
    expect(redactNative({ messaging_socket_path: "/tmp/cc-socks/1.sock" })).toEqual({ messaging_socket_path: REDACTED_PATH });
  });
  it("puts a fingerprint in place of the token of a Google Search redirect link, also in text around it", () => {
    const link = (token: string) => `https://vertexaisearch.cloud.google.com/grounding-api-redirect/${token}`;
    const [a, b] = [link("AUZIYQ_first-token=="), link("AUZIYQ_second-token%3D")];
    const out = redactNative({ uri: a, again: a, other: b, html: `<a class="x" href="${a}">x</a>` }) as Record<string, string>;
    expect(JSON.stringify(out)).not.toContain("AUZIYQ");
    expect(out["uri"]).toMatch(/\/grounding-api-redirect\/redacted-[0-9a-f]{12}$/);
    expect(out["again"]).toBe(out["uri"]);
    expect(out["other"]).not.toBe(out["uri"]);
    expect(out["html"]).toBe(`<a class="x" href="${out["uri"]}">x</a>`);
    expect(redactNative(out)).toEqual(out);
    expect(redactNative("https://example.com/a?b=c")).toBe("https://example.com/a?b=c");
  });
});
