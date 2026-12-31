// Reading a long text stops the server, so there is a limit for each frame, however many members it has that nobody knows.
import type { JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { type ClaudeNormalizerOptions, createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const LONG = `data:text/plain,${"a".repeat(900_000)}`;
const members = (count: number, from = 0): Json => Object.fromEntries(Array.from({ length: count }, (_, i) => [`later_member_${from + i}`, `${LONG}${from + i}`]));
const status = (more: Json): Json => ({ type: "system", subtype: "status", status: "requesting", uuid: "u1", session_id: "s1", ...more });
// Without `carryOriginal` nothing of such a member goes out but its name.
const push = (frames: readonly Json[], options: ClaudeNormalizerOptions = { carryOriginal: true }): string => {
  const n = createClaudeNormalizer({ invokeId: "i", ...options });
  return JSON.stringify(frames.flatMap((f) => n.push(f)));
};
/** The processor's time, not the clock's: on a busy machine the clock counts what others do. */
const work = (frames: readonly Json[]): number => {
  const from = process.cpuUsage();
  push(frames);
  const { user, system } = process.cpuUsage(from);
  return user + system;
};
const count = (text: string, part: string): number => text.split(part).length - 1;

describe("the limit for long texts", () => {
  it("counts for a whole frame: one of 60 members is read, and the others are left out", () => {
    const out = push([status(members(60))]);
    expect(count(out, "data:text/plain,")).toBe(1);
    expect(count(out, "[removed")).toBe(59);
  });
  it("CONTROL: the same members in frames of their own are all read", () => {
    const out = push(Array.from({ length: 6 }, (_, i) => status(members(1, i))));
    expect(count(out, "data:text/plain,")).toBe(6);
    expect(out).not.toContain("partial");
  });
  it("counts for members at every depth, and where the frame is of a kind that nobody knows", () => {
    const tasks = Array.from({ length: 10 }, (_, i): Json => ({ task_id: `t${i}`, ...members(1, i) }));
    expect(count(push([{ type: "system", subtype: "background_tasks_changed", uuid: "u1", session_id: "s1", tasks }]), "data:text/plain,")).toBe(1);
    expect(count(push([{ type: "a_later_kind", uuid: "u1", session_id: "s1", ...members(10) }]), "data:text/plain,")).toBe(1);
  });
  it("a frame with 60 members takes less than half the work of 60 frames with one, whose limits are their own", () => {
    const single = Array.from({ length: 60 }, (_, i) => status(members(1, i)));
    push(single.slice(0, 3));
    expect(Math.min(work([status(members(60))]), work([status(members(60))]))).toBeLessThan(work(single) / 2);
  }, 300_000);
  const text = `data:text/plain,${"word ".repeat(120_000)}`;
  it.each<[string, Json]>([
    ["a frame that goes out as it is", status({ later: text })],
    ["a frame of a later kind", { type: "a_later_kind", uuid: "u1", session_id: "s1", later: text }],
    ["a system frame of a later kind", { type: "system", subtype: "a_later_kind", uuid: "u1", session_id: "s1", later: text }],
    ["a stream event of a later kind", { type: "stream_event", uuid: "u1", session_id: "s1", parent_tool_use_id: null, event: { type: "a_later_kind" }, later: text }],
    ["the event of a stream event", { type: "stream_event", uuid: "u1", session_id: "s1", parent_tool_use_id: null, event: { type: "a_later_kind", later: text } }],
    ["a message nobody can read", { type: "assistant", uuid: "u1", session_id: "s1", parent_tool_use_id: null, message: "none", later: text }],
  ])("one text of 600,000 characters goes out whole: %s", (_, frame) => {
    expect(push([frame])).toContain(text);
  });
  it("a block that nobody knows, and only one of many long ones", () => {
    const says = (content: Json[]): Json => ({ type: "assistant", uuid: "u1", session_id: "s1", parent_tool_use_id: null, message: { id: "m1", type: "message", role: "assistant", model: "m", stop_reason: null, usage: {}, content } });
    expect(push([says([{ type: "a_later_block", later: text }])])).toContain(text);
    expect(count(push([says(Array.from({ length: 10 }, (_, i): Json => ({ type: "a_later_block", ...members(1, i) })))]), "data:text/plain,")).toBe(1);
  });
  it("and beside a subagent's report, also if it failed", () => {
    const call: Json = { type: "assistant", uuid: "u0", session_id: "s1", parent_tool_use_id: null, message: { id: "m1", type: "message", role: "assistant", model: "m", stop_reason: null, usage: {}, content: [{ type: "tool_use", id: "t1", name: "Agent", input: {} }] } };
    for (const is_error of [false, true]) {
      const answer: Json = { type: "user", uuid: "u1", session_id: "s1", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x", is_error }] }, tool_use_result: { agentId: "a1", status: "completed", later: text } };
      expect(push([call, answer]), String(is_error)).toContain(text);
    }
  });
  it("a short text that came after the limit is read again in the next frame", () => {
    const short = "data:text/plain,hello";
    expect(count(push([{ ...status({}), subtype: "a_later_kind", a: LONG.padEnd(999_990, "a"), z: short }, { ...status({}), subtype: "a_later_kind", z: short }]), short)).toBe(1);
  });
});
