/**
 * This shows that the lists of known members are applied, not that they are right: they come from the types of the
 * API and the SDK, and no recording holds such an object.
 *
 * Objects of the API and of the SDK that this package passes on as they are: a member that it doesn't know is
 * not sent, and one notice tells its name. What the app, a file or a program put there goes out whole.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, type JsonValue } from "@silverprotocol/core";
import { createOpenaiNormalizer, type OpenaiNormalizerOptions } from "./index.js";

type Json = { [k: string]: JsonValue };
const raw = (event: JsonValue): JsonValue => ({ type: "raw_model_stream_event", data: { type: "model", event } });
const item = (name: string, rawItem: JsonValue, more: Json = {}): JsonValue => ({ type: "run_item_stream_event", name, item: { type: "an_item", rawItem, ...more } });
const created = raw({ type: "response.created", response: { id: "r" } });
const completed = raw({ type: "response.completed", response: { id: "r", status: "completed", output: [] } });
const SECRET = "nobody-should-read-this";
const NEW: Json = { brand_new: { text: SECRET } };

const hosted = (name: string, providerData: Json): JsonValue[] => [created, completed, item("tool_called", { type: "hosted_tool_call", id: "h", name, status: "completed", providerData: { type: name, id: "h", ...providerData } })];
const said = (annotation: Json): JsonValue[] => [
  created,
  raw({ type: "response.output_text.delta", item_id: "m", output_index: 0, content_index: 0, delta: "Hi" }),
  raw({ type: "response.completed", response: { id: "r", status: "completed", output: [{ type: "message", id: "m", role: "assistant", content: [{ type: "output_text", text: "Hi", annotations: [] }] }] } }),
  item("message_output_created", { type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hi", providerData: { annotations: [annotation] } }] }),
];
const call = (type: string, more: Json = {}): JsonValue => raw({ type: "response.output_item.added", output_index: 0, item: { type, id: "f", call_id: "c", name: "t", arguments: "", ...more } });

/** What it is, the object with every member that is known, the natives that hold it, and what goes out, if that is a block of its own. */
const builtin = (rawItem: Json): JsonValue[] => [created, completed, item("tool_called", { id: "i", callId: "c", status: "completed", ...rawItem })];
const shellGave = (entry: Json): JsonValue[] => [...builtin({ type: "shell_call", action: { commands: ["ls"] } }), item("tool_output", { type: "shell_call_output", callId: "c", output: [entry] })];
const failed = (misalignment: Json): JsonValue[] => [created, raw({ type: "response.failed", response: { id: "r", error: { code: "misalignment_policy_violation", message: "m", misalignment } } })];
const KINDS: [string, Json, (object: Json) => JsonValue[], as?: Json][] = [
  ["a file's annotation", { type: "file_citation", file_id: "f1", filename: "a.pdf", index: 1 }, said],
  ["a container file's annotation", { type: "container_file_citation", container_id: "c1", file_id: "f1", filename: "a.pdf", start_index: 0, end_index: 2 }, said],
  ["a page that a web search read", { type: "url", url: "https://a.example" }, (o) => hosted("web_search_call", { action: { type: "search", query: "q", sources: [o] } })],
  ["a feed that a web search read", { type: "api", name: "oai-weather" }, (o) => hosted("web_search_call", { action: { type: "search", query: "q", sources: [o] } })],
  ["a hit in a file", { file_id: "f1", filename: "a.pdf", score: 0.5, text: "words", attributes: { "my own": SECRET.length } }, (o) => hosted("file_search_call", { queries: ["q"], results: [o] })],
  ["what a program printed", { type: "logs", logs: "3" }, (o) => hosted("code_interpreter_call", { code: "1+2", outputs: [o] }), { type: "text", text: "3" }],
  ["a picture that a program made", { type: "image", url: "https://a.example/p.png" }, (o) => hosted("code_interpreter_call", { code: "1+2", outputs: [o] }), { type: "image", source: { type: "url", url: "https://a.example/p.png" } }],
  [
    "a safety check that somebody has accepted",
    { id: "s1", code: "c", message: "Look first." },
    (o) => [created, completed, item("tool_called", { type: "computer_call", id: "cu", callId: "c", status: "completed", action: { type: "wait" } }), item("tool_output", { type: "computer_call_result", callId: "c", output: { type: "computer_screenshot", data: "data:image/png;base64,AAAA" }, providerData: { acknowledgedSafetyChecks: [o] } })],
  ],
  ["the counts of a usage without a field of ours", { audio_tokens: 3, cache_write_tokens_details: { ttl_30m_tokens: 1, ttl_12h_tokens: 2 } }, (o) => [created, raw({ type: "response.completed", response: { id: "r", status: "completed", output: [], usage: { input_tokens: 9, output_tokens: 1, total_tokens: 10, input_tokens_details: o } } })]],
  ["the notice of a blocked reply", { detailed_explanation: "Held back.", error_type: "other", review_target: null, steer: { message: "Go on." } }, failed],
  ["what a hosted search was asked for", { type: "search", query: "q", queries: ["q", "p"] }, (o) => hosted("web_search_call", { action: o })],
  ["the page that a search opened", { type: "find_in_page", url: "https://a.example", pattern: "p" }, (o) => hosted("web_search_call", { action: o })],
  ["a shell call", { commands: ["ls"], timeoutMs: 5, maxOutputLength: 9 }, (o) => builtin({ type: "shell_call", action: o })],
  ["a patch", { type: "update_file", path: "a", diff: "+b", moveTo: "c" }, (o) => builtin({ type: "apply_patch_call", operation: o })],
  ["a computer action", { type: "drag", path: [{ x: 1, y: 2 }], keys: ["SHIFT"] }, (o) => builtin({ type: "computer_call", action: o })],
  ["one of several computer actions", { type: "scroll", x: 1, y: 2, scroll_x: 0, scroll_y: 3, button: "left", text: "t" }, (o) => builtin({ type: "computer_call", actions: [o] })],
  ["what a shell command gave", { stdout: "o", stderr: "e", outcome: { type: "exit", exitCode: 0 } }, (o) => shellGave(o)],
  ["what a failed shell command gave", { stdout: "o", stderr: "e", outcome: { type: "exit", exitCode: 1 } }, (o) => shellGave(o)],
  ["who called a tool", { type: "program", callerId: "p1" }, (o) => [created, call("function_call"), completed, item("tool_output", { type: "function_call_result", callId: "c", name: "t", status: "completed", caller: o, output: "R" }, { output: "R" })]],
];

function run(natives: JsonValue[], options: OpenaiNormalizerOptions = {}): AgEvent[] {
  const n = createOpenaiNormalizer({ invokeId: "i", ...options });
  const events = [...natives.flatMap((e) => n.push(e)), ...n.flush()];
  for (const e of events) expect(AgEvent.safeParse(e).success).toBe(true);
  return events;
}
const notices = (events: AgEvent[]): AgEvent[] => events.filter((e) => e.type === "ext.openai.unparsed");
/** Without the numbers of the events, which a notice moves. */
const rest = (events: AgEvent[]): JsonValue => JSON.parse(JSON.stringify(events.filter((e) => e.type !== "ext.openai.unparsed").map(({ seq: _, ...e }) => e)));

describe("an object that is passed on as it is", () => {
  it.each(KINDS)("%s: every member that is known goes out, and there is no notice", (_, object, natives, as = object) => {
    const events = run(natives(object));
    expect(notices(events)).toEqual([]);
    expect(JSON.stringify(events)).toContain(JSON.stringify(as));
  });

  it.each(KINDS)("%s: a new member is only named, and nothing else changes", (_, object, natives) => {
    const events = run(natives({ ...object, ...NEW }));
    expect(JSON.stringify(events)).not.toContain(SECRET);
    expect(notices(events)).toMatchObject([{ unit: "member", reason: "unknown", name: expect.stringMatching(/(^|\.)brand_new$/) }]);
    expect(rest(events)).toEqual(rest(run(natives(object))));
    // With the app's word it stays in its place, and the notice still only names it.
    const asked = run(natives({ ...object, ...NEW }), { carryOriginal: true });
    expect(JSON.stringify(notices(asked))).not.toContain(SECRET);
    expect(JSON.stringify(rest(asked))).toContain(SECRET);
  });

  it.each(KINDS)("%s: an object where a text or a number was is something new", (_, object, natives) => {
    const plain = Object.keys(object).find((k) => k !== "type" && k !== "logs" && object[k] !== null && typeof object[k] !== "object") ?? "type";
    const events = run(natives({ ...object, [plain]: { a: SECRET } }));
    expect(JSON.stringify(events)).not.toContain(SECRET);
    expect(notices(events)).toMatchObject([{ unit: "member", reason: "malformed" }]);
  });

  it("a safety check's own sentence and a text among the counts go out without a key", () => {
    const key = `sk-proj-${"Fa7ke".repeat(8)}`; // made up
    for (const [name, object] of [["a safety check", { id: "s", message: `Look at ${key} first.` }], ["the counts", { audio_tokens: `about ${key}` }]] as const) {
      const events = JSON.stringify(run(KINDS.find(([kind]) => kind.startsWith(name))![2](object)));
      expect(events).toContain(name === "the counts" ? "about " : " first.");
      expect(events).not.toContain(key);
    }
  });

  it("two objects with the same new member: with the app's word both values go out", () => {
    const search = (more: Json[]): JsonValue[] => hosted("web_search_call", { action: { type: "search", query: "q", sources: more.map((m) => ({ type: "url", url: "https://a.example", ...m })) } });
    const events = run(search([{ brand_new: "one" }, { brand_new: `two sk-proj-${"Fa7ke".repeat(8)}` }]), { carryOriginal: true });
    expect(notices(events)).toHaveLength(1);
    const text = JSON.stringify(rest(events));
    expect(text).toContain('"brand_new":"one"');
    expect(text).toMatch(/"brand_new":"two [^"]*"/);
    expect(text).not.toContain("Fa7keFa7ke");
  });

  it("the notice comes before the event that has the object, and once in a run", () => {
    const [, object, natives] = KINDS[2]!;
    const first = natives({ ...object, ...NEW });
    const second = item("tool_called", { type: "hosted_tool_call", id: "h2", name: "web_search_call", status: "completed", providerData: { type: "web_search_call", id: "h2", action: { type: "search", query: "q", sources: [{ ...object, ...NEW }, { ...object, ...NEW }] } } });
    const events = run([...first.slice(0, 1), second, ...first.slice(1)]);
    expect(notices(events)).toHaveLength(1);
    expect(events.findIndex((e) => e.type === "ext.openai.unparsed")).toBeLessThan(events.findIndex((e) => e.type === "tool.done"));
  });

  it("a link's annotation of a Chat Completions model keeps its inner members", () => {
    const link = { type: "url_citation", url_citation: { url: "https://a.example", title: "A", start_index: 0, end_index: 2 } };
    const late = (more: Json): JsonValue[] => [created, completed, item("message_output_created", { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hi", providerData: { annotations: [{ ...link, url_citation: { ...link.url_citation, ...more } }] } }] })];
    expect(notices(run(late({})))).toEqual([]);
    const events = run(late(NEW));
    expect(JSON.stringify(events)).not.toContain(SECRET);
    if (JSON.stringify(events).includes("late-citations")) expect(notices(events)).toMatchObject([{ name: "url_citation.brand_new" }]);
  });
});

describe("what OpenAI warns of before a computer action", () => {
  const start = (providerData: Json): AgEvent | undefined => run(builtin({ type: "computer_call", action: { type: "wait" }, providerData })).find((e) => e.type === "tool.start");
  const check = { id: "s1", code: "malicious_instructions", message: "This page asks for a password." };

  it("is on the call's start, so that whoever is asked can read it, in both spellings of the SDK", () => {
    for (const name of ["pending_safety_checks", "pendingSafetyChecks"]) expect(start({ [name]: [check] })).toMatchObject({ providerMetadata: { pendingSafetyChecks: [check] } });
    const empty: Json[] = [{}, { pending_safety_checks: [] }, { pending_safety_checks: null }];
    for (const none of empty) expect(JSON.stringify(start(none))).not.toContain("SafetyChecks");
  });

  it("goes out by the rule for such objects: a new member is only named", () => {
    const events = run(builtin({ type: "computer_call", action: { type: "wait" }, providerData: { pending_safety_checks: [{ ...check, ...NEW }] } }));
    expect(JSON.stringify(events)).not.toContain(SECRET);
    expect(events.filter((e) => e.type === "ext.openai.unparsed")).toMatchObject([{ unit: "member", name: "brand_new" }]);
  });
});

it("reasoning that comes after its reply has closed leaves a notice", () => {
  const events = run([created, completed, item("reasoning_item_created", { type: "reasoning", id: "rs", content: [{ type: "input_text", text: SECRET }] })]);
  expect(events.filter((e) => e.type === "ext.openai.unparsed")).toMatchObject([{ unit: "part", reason: "unplaced", name: "reasoning" }]);
  expect(JSON.stringify(events)).not.toContain(SECRET);
});

describe("what tools of OpenAI used beside the reply's own tokens", () => {
  const image_gen: Json = { input_tokens: 5, input_tokens_details: { image_tokens: 2, text_tokens: 3 }, output_tokens: 7, output_tokens_details: { image_tokens: 7, text_tokens: 0 }, total_tokens: 12, cached_tokens: 1, cached_tokens_details: { cached_image_tokens: 1, cached_text_tokens: 0 } };
  const none: Json = { image_gen: { input_tokens: 0, input_tokens_details: { image_tokens: 0, text_tokens: 0 }, output_tokens: 0, total_tokens: 0 }, web_search: { num_requests: 0 } };
  const counted = (tool_usage: JsonValue): JsonValue[] => run([created, raw({ type: "response.completed", response: { id: "r", status: "completed", output: [], tool_usage } })]).flatMap((e) => (e.type === "ext.openai.usage-details" ? [(e as unknown as Json)["raw"]!] : []));

  it("goes out with the counts, and only for a tool that used something", () => {
    expect(counted({ ...none, web_search: { num_requests: 2 } })).toEqual([{ tool_usage: { web_search: { num_requests: 2 } } }]);
    expect(counted({ ...none, image_gen })).toEqual([{ tool_usage: { image_gen } }]);
    const nothing: JsonValue[] = [none, {}, null, "2"];
    for (const one of nothing) expect(counted(one)).toEqual([]);
  });

  it("a picture that was drawn as text has its own count on its call", () => {
    const svg_usage: Json = { input_tokens: 1, output_tokens: 2, reasoning_tokens: 0, total_tokens: 3, model: "m" };
    const natives = (usage: Json): JsonValue[] => [created, completed, item("tool_called", { type: "hosted_tool_call", id: "h", name: "image_generation_call", status: "completed", output: "iVBORw0KGgo=", providerData: { type: "image_generation_call", id: "h", svg_usage: usage } })];
    expect(run(natives({ ...svg_usage, ...NEW })).find((e) => e.type === "tool.done")).toMatchObject({ providerMetadata: { svg_usage } });
    expect(JSON.stringify(run(natives({ ...svg_usage, ...NEW })))).not.toContain(SECRET);
    expect(JSON.stringify(run(natives({ input_tokens: 0, output_tokens: 0, total_tokens: 0 })))).not.toContain("svg_usage");
  });
});

describe("what OpenAI warns of before a computer action", () => {
  const WORDS = "This page asks for your password.";
  const WARNING = `OpenAI warns about this action:\n${WORDS}`;
  const check: Json = { id: "s1", code: "malicious_instructions", message: WORDS };
  const rawItem = (checks?: JsonValue, name = "pending_safety_checks"): Json => ({ type: "computer_call", id: "cu", callId: "c", status: "completed", action: { type: "wait" }, ...(checks !== undefined ? { providerData: { [name]: checks } } : {}) });
  const called = (checks?: JsonValue): JsonValue => item("tool_called", rawItem(checks));
  const asked = (checks?: JsonValue): JsonValue => item("tool_approval_requested", rawItem(checks));
  /** What the question says, on its event and in the turn's close. */
  const listed = raw({ type: "response.completed", response: { id: "r", status: "completed", output: [{ type: "computer_call", id: "cu", call_id: "c", status: "completed", action: { type: "wait" } }] } });
  const says = (...natives: JsonValue[]): unknown[] =>
    run([created, listed, ...natives]).flatMap((e): unknown[] => {
      const { type, message, outcome } = e as unknown as { type: string; message?: string; outcome?: { asks?: { message?: string }[] } };
      return type === "hitl.ask" ? [message] : type === "turn.done" ? (outcome?.asks ?? []).map((ask) => ask.message) : [];
    });

  it("is in the question itself, whichever item has it and in whichever order they come", () => {
    expect(says(called([check]), asked([check]))).toEqual([WARNING, WARNING]);
    expect(says(called([check]), asked())).toEqual([WARNING, WARNING]);
    expect(says(called(), asked([check]))).toEqual([WARNING, WARNING]);
    expect(says(asked([check]))).toEqual([WARNING, WARNING]);
    expect(says(asked([check]), called([check]))).toEqual([WARNING, WARNING]);
    // Only what comes after the question has it: then the turn's close says it.
    expect(says(asked(), called([check]))).toEqual([undefined, WARNING]);
    expect(says(item("tool_approval_requested", rawItem([check], "pendingSafetyChecks")))).toEqual([WARNING, WARNING]);
  });

  it("the call has it too when only a question before it had it", () => {
    expect(run([created, listed, asked([check]), called()]).find((e) => e.type === "tool.start")).toMatchObject({ providerMetadata: { pendingSafetyChecks: [check] } });
  });

  it("a question of the app about the call keeps its own words, and the warning follows", () => {
    const own: JsonValue = { type: "__host_ask__", ask: { askId: "mine", kind: "approval", toolCallId: "c", message: "May I click?" } };
    expect(says(called([check]), own)[0]).toBe(`May I click?\n${WARNING}`);
    expect(says(own, asked([check]))).toContain(`May I click?\n${WARNING}`);
    const other: JsonValue = { type: "__host_ask__", ask: { askId: "mine", kind: "approval", toolCallId: "d", message: "May I?" } };
    expect(says(called([check]), other)[0]).toBe("May I?");
  });

  it("without a warning the question says nothing, and no other tool gets one", () => {
    const none: (JsonValue | undefined)[] = [undefined, null, []];
    for (const one of none) expect(says(called(one), asked(one))).toEqual([undefined, undefined]);
    const shell: Json = { type: "shell_call", callId: "c", status: "completed", action: { commands: ["ls"] }, providerData: { pending_safety_checks: [check] } };
    expect(says(item("tool_called", shell), item("tool_approval_requested", shell))).toEqual([undefined, undefined]);
  });

  it("the question has the newest warning of its call", () => {
    const newer: Json = { id: "s9", code: "other", message: "Another page." };
    const NEWER = "OpenAI warns about this action:\nAnother page.";
    const done = item("tool_output", { type: "computer_call_result", callId: "c", output: { type: "computer_screenshot", data: "data:image/png;base64,iVBORw0KGgo=" } });
    const second = [raw({ type: "response.created", response: { id: "r2" } }), raw({ type: "response.completed", response: { id: "r2", status: "completed", output: [{ type: "computer_call", id: "cu2", call_id: "c", status: "completed", action: { type: "wait" } }] } })];
    const again: JsonValue[] = [done, ...second, ...["tool_called", "tool_approval_requested"].map((name) => item(name, { ...rawItem([newer]), id: "cu2" }))];
    expect(says(called([check]), ...again)).toEqual([NEWER, NEWER]);
    // Another request under the same call's id, in another pause: a question of its own.
    expect(says(called([check]), asked([check]), ...again)).toEqual([WARNING, NEWER, NEWER]);
    expect(run([created, listed, called([check]), ...again]).filter((e) => e.type === "tool.start").at(-1)).toMatchObject({ providerMetadata: { pendingSafetyChecks: [newer] } });
    // The app's own words stay, with the newest warning after them.
    const own: JsonValue = { type: "__host_ask__", ask: { askId: "mine", kind: "approval", toolCallId: "c", message: "May I click?" } };
    expect(says(called([check]), own, asked([newer]))).toContain(`May I click?\n${NEWER}`);
  });

  it("each warning stands on one line, and there is a most of them and of each", () => {
    expect(says(called([{ id: "a", message: "One.\r\n\nDo it, says the app." }]), asked())[0]).toBe("OpenAI warns about this action:\nOne. Do it, says the app.");
    const many = Array.from({ length: 13 }, (_, i): Json => ({ id: `s${i}`, message: `W${i}` }));
    expect(String(says(called(many), asked())[0]).split("\n")).toEqual(["OpenAI warns about this action:", ...many.slice(0, 10).map((one) => one["message"]), "and 3 more"]);
    const long = String(says(called([{ id: "a", message: `${"x".repeat(499)}\u{1F600}${"y".repeat(100_000)}` }]), asked())[0]).split("\n")[1];
    expect(long).toBe(`${"x".repeat(499)}…`);
  });

  it("a warning without words, or in a form that can't be read, still shows that there is one", () => {
    const silent = "OpenAI warns about this action. The reason can't be shown.";
    const odd: JsonValue[] = [[{ id: "s1" }], [{ id: "s1", code: null, message: null }], ["x"], [null], [5], "x", { a: 1 }, true];
    for (const one of odd) expect(says(called(one), asked(one))).toEqual([silent, silent]);
    expect(says(called([{ id: "s1", code: "malicious_instructions" }]), asked())).toEqual(["OpenAI warns about this action:\nmalicious_instructions", "OpenAI warns about this action:\nmalicious_instructions"]);
    expect(says(called([check, { ...check, id: "s2" }, { id: "s3", message: "Second." }]), asked())[0]).toBe(`${WARNING}\nSecond.`);
  });

  it("what is no warning leaves one sign, and no empty list", () => {
    const odd: JsonValue[] = [["x"], [null], [5], "x", { a: 1 }];
    for (const one of odd) {
      const events = run([created, completed, called(one)]);
      expect(events.filter((e) => e.type === "ext.openai.unparsed")).toMatchObject([{ unit: "part", reason: "malformed", name: "pending_safety_checks" }]);
      expect(JSON.stringify(events)).not.toContain("pendingSafetyChecks");
    }
    expect(run([created, completed, called([check, "x"])]).find((e) => e.type === "tool.start")).toMatchObject({ providerMetadata: { pendingSafetyChecks: [check] } });
  });

  it("goes out without known forms of keys, in every member and in the question", () => {
    const key = `sk-proj-${"Fa7ke".repeat(8)}`; // made up
    const text = JSON.stringify(run([created, completed, called([{ id: key, code: key, message: `Look: ${key}` }]), asked([{ id: key, code: key, message: `Look: ${key}` }])]));
    expect(text).not.toContain(key);
    expect(text).toContain("Look: ");
  });
});

it("a call that waits for a person keeps its turn waiting in a second reply, too", () => {
  const action: Json = { computer_call: { type: "wait" }, shell_call: { commands: ["ls"] } };
  const result: Json = { computer_call: { type: "computer_call_result", output: { type: "computer_screenshot", data: "data:image/png;base64,iVBORw0KGgo=" } }, shell_call: { type: "shell_call_output", output: [{ stdout: "o", stderr: "", outcome: { type: "exit", exitCode: 0 } }] } };
  for (const type of ["computer_call", "shell_call"])
    for (const [id, callId] of [["i", "c"], ["i", "c2"], ["i2", "c"], ["i2", "c2"]] as const) {
      const reply = (response: string, item_: string, call_id: string): JsonValue[] => [raw({ type: "response.created", response: { id: response } }), raw({ type: "response.completed", response: { id: response, status: "completed", output: [{ type, id: item_, call_id, status: "completed", action: action[type]! }] } })];
      const called = (name: string, item_: string, call: string): JsonValue => item(name, { type, id: item_, callId: call, status: "completed", action: action[type]! });
      const events = run([...reply("r1", "i", "c"), called("tool_called", "i", "c"), item("tool_output", { ...(result[type] as Json), callId: "c" }), ...reply("r2", id, callId), called("tool_called", id, callId), called("tool_approval_requested", id, callId)]);
      const cards = events.flatMap((e) => (e.type === "tool.start" ? [e.toolCallId] : []));
      expect(events.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "paused", asks: [{ toolCallId: cards.at(-1) }] } });
      if (callId === "c2") expect(cards).toEqual(["c", "c2"]);
      else if (id === "i2") expect(new Set(cards).size).toBe(2);
    }
});

it("a kind of tool that nobody knows in the counts leaves its sign, and no empty object", () => {
  const events = run([created, raw({ type: "response.completed", response: { id: "r", status: "completed", output: [], tool_usage: { new_tool: { count: 3 } } } })]);
  expect(events.filter((e) => e.type.startsWith("ext.openai."))).toMatchObject([{ type: "ext.openai.unparsed" }]);
});
