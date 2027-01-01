/**
 * still-runs.ts: the work in the background that Claude Code named last, for the report of how an input stands.
 */
import type { AgRunningWork, JsonValue } from "@silverprotocol/core";
import { forgetOldest } from "./newest.js";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

export function createStillRuns(): { read(native: unknown): void; now(runHasEnded: boolean): AgRunningWork[] | undefined } {
  /** The call that started a task, by the task's id. */
  const calls = new Map<string, string>();
  let listed: string[] | undefined;
  /** The tasks that have started, and of which nothing says yet that they ended. Work that Claude waits for stands in no list. */
  const open = new Set<string>();
  return {
    read(native) {
      if (!isObject(native) || native["type"] !== "system") return;
      const { subtype, task_id: task, tool_use_id: call, tasks } = native;
      if (subtype === "task_started" && typeof task === "string") {
        open.add(task);
        if (typeof call === "string") calls.set(task, call);
        forgetOldest(calls);
      }
      if (subtype === "task_notification" && typeof task === "string") open.delete(task);
      if (subtype !== "background_tasks_changed" || !Array.isArray(tasks)) return;
      // Ambient ones are no work: Claude Code says that a host leaves them out.
      listed = tasks.flatMap((one) => (isObject(one) && typeof one["task_id"] === "string" && one["ambient"] !== true ? [one["task_id"]] : []));
    },
    now(runHasEnded) {
      const isEmpty = listed === undefined ? open.size === 0 : listed.length === 0;
      // The list is empty before the last answer has come, and what still stood in it at the end nobody knows.
      if (listed === undefined || isEmpty || runHasEnded) return isEmpty && runHasEnded ? [] : undefined;
      return listed.map((id) => {
        const toolCallId = calls.get(id);
        return { id, ...(toolCallId !== undefined ? { toolCallId } : {}) };
      });
    },
  };
}
