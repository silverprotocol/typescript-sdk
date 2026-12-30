// The command of a hook that refused stays on the server; the reason that it gave goes out.
import { AgEvent, type JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const COMMAND = "/srv/rules/check.sh a]: b";
const QUOTED = `[${COMMAND}]: not on Fridays`;
const usage: Json = { input_tokens: 1, output_tokens: 1 };
const frame = (type: string, more: Json): Json => ({ type, uuid: `u-${type}`, session_id: "s1", parent_tool_use_id: null, ...more });
const call = (name: string): Json => frame("assistant", { message: { id: "m1", type: "message", role: "assistant", model: "m", content: [{ type: "tool_use", id: "t1", name, input: {} }], stop_reason: null, usage } });
const result = (more: Json): Json => frame("result", { subtype: "success", is_error: false, num_turns: 1, result: "", stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [], ...more });
const refusedCall = (name: string, content: JsonValue, report: JsonValue, isError = true): Json[] => [
  call(name),
  frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content, ...(isError ? { is_error: true } : {}) }] }, tool_use_result: report }),
];
const run = (frames: readonly JsonValue[], carryErrorText = false): string => {
  const n = createClaudeNormalizer({ invokeId: "i", carryErrorText });
  const evs = [...frames.flatMap((f) => n.push(f)), ...n.flush()];
  for (const e of evs) expect(AgEvent.safeParse(e).success, JSON.stringify(e)).toBe(true);
  return JSON.stringify(evs);
};

const pre = `PreToolUse:Bash hook error: ${QUOTED}\n`;
const task = `TaskCreated hook feedback:\n${QUOTED}`;
const done = `TaskCompleted hook feedback:\n${QUOTED}\n`;
const blocked = (event: string, prompt: string): string => `${event} operation blocked by hook:\n${QUOTED}\n\n\nOriginal prompt: ${prompt}`;
const own = (text: string): Json[] => [frame("system", { subtype: "informational", content: text, level: "warning" }), result({ num_turns: 0, result: text })];
const compact = `Compaction blocked by PreCompact hook: ${QUOTED}`;

describe("a hook that refused", () => {
  it.each<[string, JsonValue[]]>([
    ["a tool call", refusedCall("Bash", pre, `Error: ${pre}`)],
    ["a tool call, as blocks", refusedCall("Bash", [{ type: "text", text: pre }], `Error: ${pre}`)],
    ["a new task", refusedCall("TaskCreate", task, `Error: ${task}`)],
    ["the end of a task", refusedCall("TaskUpdate", done, { success: false, taskId: "1", updatedFields: [], error: done }, false)],
    ["a message", own(blocked("UserPromptSubmit", "go"))],
    ["a message that holds the same signs", own(blocked("UserPromptSubmit", "see [1]: this"))],
    ["a command of the person", own(blocked("UserPromptExpansion", "/hello"))],
    ["a compaction", [
      frame("system", { subtype: "status", status: null, compact_result: "failed", compact_error: `skipped: ${compact}` }),
      frame("assistant", { message: { id: "m2", type: "message", role: "assistant", model: "<synthetic>", content: [{ type: "text", text: compact }], stop_reason: null, usage }, local_command_source: `<local-command-stderr>${compact}</local-command-stderr>` }),
      result({ num_turns: 0, result: compact }),
    ]],
  ])("%s: its command is not sent, its reason is", (what, frames) => {
    const out = run(frames);
    expect(out).not.toMatch(/srv|check\.sh|a\]: b/);
    // The words of a failed request are not shown at all.
    if (what === "a compaction") expect(out).toContain("Details are not shown.");
    else expect(out).toContain("[removed]: not on Fridays");
  });

  it("what the person had written stays", () => {
    expect(run(own(blocked("UserPromptSubmit", "see [1]: this")))).toContain("Original prompt: see [1]: this");
  });

  it("without the sign that ends the command, all of it goes", () => {
    expect(run(refusedCall("Bash", "PreToolUse:Bash hook error: [/srv/rules/check.sh", "x"))).not.toContain("srv");
  });

  it.each([
    `PreToolUse hook for Bash refused: ${QUOTED}`,
    `Blocked by a hook [${COMMAND}] not on Fridays`,
    `Hook error:\n${QUOTED}`,
  ])("the same in words that no version was seen to use is held back whole: %s", (text) => {
    for (const frames of [refusedCall("Bash", text, `Error: ${text}`), own(text)]) {
      const out = run(frames);
      expect(out).not.toMatch(/srv|not on Fridays/);
      expect(out).toContain("[removed]");
    }
  });

  it("an error of a tool stays, also one that speaks of a hook and has brackets", () => {
    const texts = ["React Hook useEffect has a missing dependency: [user]", "React Hook useMemo has missing dependencies: [a, b]", "The git hook file was not found [ENOENT]", "could not attach hook to process [pid 12]"];
    for (const text of texts) expect(run(refusedCall("mcp__a__lint", text, `Error: ${text}`), true)).toContain(text);
    // Where Claude Code says that the tool itself failed or that the call was let through, any other text stays too.
    const [asks = {}, answer = {}] = refusedCall("mcp__a__lint", "a hook in [src/a.ts]: wrong", "Error: a hook in [src/a.ts]: wrong");
    const noted = (note: Json): string => run([asks, { ...answer, tool_result_meta: [{ id: "t1", ...note }] }], true);
    expect(noted({ mcp_error_source: "downstream_error" })).toContain("src/a.ts");
    expect(noted({ permission_decision: { decision: "accept" } })).toContain("src/a.ts");
    expect(noted({ non_execution_kind: "permission-rule" })).not.toContain("src/a.ts");
  });

  it("marked as a hook's refusal, unknown words that quote a command are held back, and a plain reason stays", () => {
    const by = (text: string): string => {
      const [asks = {}, answer = {}] = refusedCall("Bash", text, `Error: ${text}`);
      return run([asks, { ...answer, tool_result_meta: [{ id: "t1", refused_by: "hook" }] }]);
    };
    expect(by(`Refused by policy: ${QUOTED}`)).not.toContain("srv");
    expect(by(`\n${pre}`)).not.toContain("srv");
    expect(by("not on Fridays")).toContain("not on Fridays");
  });

  it("a hook that gives its reason without a command: the reason stays, brackets and all", () => {
    for (const reason of ["see [SEC-12] for this", "ask in [#ops]: they know", "not on Fridays"]) {
      const text = `PreToolUse:mcp__a__pay hook error: ${reason}`;
      const [asks = {}, answer = {}] = refusedCall("mcp__a__pay", text, `Error: ${text}`);
      expect(run([asks, answer], true)).toContain(reason);
      expect(run([asks, { ...answer, tool_result_meta: [{ id: "t1", non_execution_kind: "permission-rule", refused_by: "hook" }] }])).toContain(reason);
    }
  });

  it("CONTROL: other failures and refusals are sent as they are", () => {
    for (const text of ["not on Fridays", "Exit code 1\nhusky - pre-commit hook exited\n[STARTED] lint", "Webhook [w1] not found", "The hook refused this."]) {
      expect(run(refusedCall("Bash", text, `Error: ${text}`))).toContain(JSON.stringify(text).slice(1, -1));
    }
  });

  it("where Claude Code says who refused, that decides and not the words", () => {
    const by = (who: string): Json[] => {
      const [asks = {}, answer = {}] = refusedCall("Bash", pre, `Error: ${pre}`);
      return [asks, { ...answer, tool_result_meta: [{ id: "t1", non_execution_kind: "permission-rule", refused_by: who }] }];
    };
    expect(run(by("hook"))).not.toContain("srv");
    expect(run(by("rule"))).toContain(COMMAND);
    const text = blocked("UserPromptSubmit", "go");
    const ending = (kind: string): Json => result({ num_turns: 0, result: text, prompt_ending: { kind } });
    expect(run([ending("blocked_by_hook")])).not.toContain("srv");
    expect(run([ending("other")])).toContain(COMMAND);
  });

  it("CONTROL: an answer of the model and the output of a tool that ran are sent as they are", () => {
    const says = (text: string): Json => frame("assistant", { message: { id: "m1", type: "message", role: "assistant", model: "m", content: [{ type: "text", text }], stop_reason: null, usage } });
    expect(run([says(pre), result({ result: pre })])).toContain(COMMAND);
    expect(run(refusedCall("Bash", pre, { stdout: pre, stderr: "" }, false))).toContain(COMMAND);
  });
});

/**
 * Real runs of Claude Code with a hook that refused: these are its words, version by version. A published version keeps
 * them. The versions are spread over the supported range: no more than five published ones in a row are left out.
 * Add a new version here, from a run, before the range is widened to it.
 */
const VERSIONS = [
  ...[76, 77, 81, 84, 85, 87, 89, 90, 92, 94, 98, 101, 107, 112, 113, 119, 123, 131, 137, 141].map((patch) => `0.2.${patch}`),
  ...[146, 150, 156, 161, 166, 170, 175, 181, 186, 190, 195, 199, 205, 211, 216, 222, 228, 234, 240, 247, 248, 258, 260, 265, 270, 272, 275, 278, 280, 282, 283, 285, 290, 292, 296, 300, 303, 304, 310, 314, 315, 316, 317, 318, 319, 321, 322, 323, 324, 325, 326, 327, 328, 329, 330, 331, 332, 333, 334, 335, 336, 337, 339, 340, 341, 345, 346, 347, 348, 349, 350, 351, 352, 353, 354, 355, 356, 357, 358].map((patch) => `0.3.${patch}`),
];
/** A situation is here from the first version in which Claude Code named the command there. */
const since = (version: string, first: string): boolean => {
  const [a = [], b = []] = [version, first].map((v) => v.split(".").map(Number));
  return (a[1] ?? 0) !== (b[1] ?? 0) ? (a[1] ?? 0) > (b[1] ?? 0) : (a[2] ?? 0) >= (b[2] ?? 0);
};

describe("the words of each version that was run", () => {
  it.each(VERSIONS)("%s", (version) => {
    const compaction = since(version, "0.3.181") ? compact : `Error: ${compact}`;
    const said: [string, Json[]][] = [
      ["0.2.76", refusedCall("Bash", pre, `Error: ${pre}`)],
      ["0.2.76", refusedCall("TaskUpdate", done, { success: false, taskId: "1", updatedFields: [], error: done }, false)],
      ["0.2.84", refusedCall("TaskCreate", task, `Error: ${task}`)],
      ["0.2.107", [
        frame("system", { subtype: "status", status: null, compact_result: "failed", compact_error: since(version, "0.3.270") ? `skipped: ${compact}` : compact }),
        frame("assistant", { message: { id: "m2", type: "message", role: "assistant", model: "<synthetic>", content: [{ type: "text", text: compaction }], stop_reason: null, usage } }),
        ...(since(version, "0.3.181") ? [result({ num_turns: 0, result: compact })] : []),
      ]],
      ["0.3.181", own(blocked("UserPromptSubmit", "go"))],
      ["0.3.181", own(blocked("UserPromptExpansion", "/hello"))],
    ];
    for (const [first, frames] of said) if (since(version, first)) {
      const out = run(frames);
      expect(out).not.toContain("srv");
      expect(out).toMatch(/\[removed\]: not on Fridays|Details are not shown/);
    }
  });
});

it("carryAgentInstructions sends the command", () => {
  const n = createClaudeNormalizer({ invokeId: "i", carryAgentInstructions: true });
  expect(JSON.stringify(refusedCall("Bash", pre, `Error: ${pre}`).flatMap((f) => n.push(f)))).toContain(COMMAND);
});

/** Made up, in the form of a real one. */
const KEY = `sk-ant-api03-${"Zq7".repeat(12)}Zq7Z`;
const EVERY = { carryOriginal: true, carryErrorText: true, carryCost: true, carryAccountState: true, carryToolList: true, carrySessionSettings: true, carryAgentInstructions: true, carryDiagnostics: true, carrySummary: true };
describe("a key of a known form in what a hook that refused says", () => {
  const COMMANDS: [string, string][] = [["in its command", `[/srv/check.sh ${KEY}]: not on Fridays`], ["in its reason", `[/srv/check.sh]: not on Fridays, says ${KEY}`]];
  const texts = (quoted: string): [string, JsonValue[]][] => {
    const inTask = `TaskCompleted hook feedback:\n${quoted}\n`;
    const [asks = {}, answer = {}] = refusedCall("TaskUpdate", inTask, null, false);
    const { tool_use_result: _, ...withoutReport } = answer;
    const compaction = `Compaction blocked by PreCompact hook: ${quoted}`;
    const prompt = (event: string): Json[] => own(`${event} operation blocked by hook:\n${quoted}\n\n\nOriginal prompt: go`);
    return [
      ["a tool call", refusedCall("Bash", `PreToolUse:Bash hook error: ${quoted}\n`, `Error: PreToolUse:Bash hook error: ${quoted}\n`)],
      ["a new task", refusedCall("TaskCreate", `TaskCreated hook feedback:\n${quoted}`, `Error: TaskCreated hook feedback:\n${quoted}`)],
      ["the end of a task", refusedCall("TaskUpdate", inTask, { success: false, taskId: "1", updatedFields: [], error: inTask }, false)],
      ["the end of a subagent's task, which has no report", [{ ...asks, parent_tool_use_id: "a1" }, { ...withoutReport, parent_tool_use_id: "a1" }]],
      ["a message", prompt("UserPromptSubmit")],
      ["a command of the person", prompt("UserPromptExpansion")],
      ["a compaction", [
        frame("system", { subtype: "status", status: null, compact_result: "failed", compact_error: `skipped: ${compaction}` }),
        frame("assistant", { message: { id: "m2", type: "message", role: "assistant", model: "<synthetic>", content: [{ type: "text", text: compaction }], stop_reason: null, usage }, local_command_source: `<local-command-stderr>${compaction}</local-command-stderr>` }),
        result({ num_turns: 0, result: compaction }),
      ]],
    ];
  };
  const SETS: [string, Partial<typeof EVERY>][] = [["nothing set", {}], ["every option on", EVERY]];
  const cases = SETS.flatMap(([set, options]) => COMMANDS.flatMap(([where, quoted]) => texts(quoted).map(([what, frames]) => [what, where, set, options, frames] as const)));
  it.each(cases)("%s, %s, %s: the key is not sent", (what, _, set, options, frames) => {
    const n = createClaudeNormalizer({ invokeId: "i", ...options });
    const out = JSON.stringify([...frames.flatMap((f) => n.push(f)), ...n.flush()]);
    expect(out).not.toContain("Zq7");
    if (set === "nothing set") expect(out).not.toContain("/srv");
    if (what !== "a compaction" || set !== "nothing set") expect(out).toContain("not on Fridays");
  });
});

describe("a long text", () => {
  // Every pattern here reads a text of any length in one go. One that began again at every bracket took 19 seconds for the
  // first of these.
  const PIECES = ["[", "]", "[]", "]:", "]: ", "[x]: ", "hook ", "hook [", "hook error: ", "Error: ", "\n\nOriginal prompt: ", " ", "\n", "a", "a:"];
  const BEGINNINGS = ["", "PreToolUse:Bash hook error: ", "PreToolUse:Bash hook error: [", "TaskCompleted hook feedback:\n[", "hook ["];
  const shapes: [string, (text: string) => Json[]][] = [
    ["marked as a hook's refusal", (text) => refusedCall("Bash", text, `Error: ${text}`).map((f) => (f["type"] === "user" ? { ...f, tool_result_meta: [{ id: "t1", non_execution_kind: "permission-rule", refused_by: "hook" }] } : f))],
    ["without a mark", (text) => refusedCall("Bash", text, `Error: ${text}`)],
    ["not marked as an error", (text) => refusedCall("TaskUpdate", text, { success: false, error: text }, false)],
    ["Claude Code's own", own],
  ];
  it.each(shapes)("is read in one go: %s", (_, frames) => {
    for (const before of BEGINNINGS)
      for (const piece of PIECES) {
        const all = frames(before + piece.repeat(Math.ceil(80_000 / piece.length)));
        const n = createClaudeNormalizer({ invokeId: "i" });
        const from = performance.now();
        for (const frame of all) n.push(frame);
        expect(performance.now() - from, JSON.stringify([before, piece])).toBeLessThan(20_000);
      }
  }, 60_000);
});
