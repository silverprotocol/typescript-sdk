import { describe, expect, it } from "vitest";
import type { Fault } from "./names.js";
import { search, SETTINGS } from "./search.js";

// The normal run takes every sequence of two steps, and of three on the plain host. The full one takes three everywhere:
// INPUT_HOST_FULL=1 npx vitest run packages/e2e/src/input-host/search. For more: INPUT_HOST_STEPS=5.
const FULL = process.env["INPUT_HOST_FULL"] === "1" || process.env["INPUT_HOST_STEPS"] !== undefined;
const STEPS = Number(process.env["INPUT_HOST_STEPS"] ?? 3);
const LIMIT = STEPS > 3 ? 6 * 60 * 60_000 : 240_000;
const AFTER_START = FULL ? Math.max(STEPS - 1, 2) : 1;

/** Where runs get interesting: from there a few steps reach further. */
const STARTS = [["R", "ask", "yes"], ["R", "ask, and go on"], ["R", "M"], ["R", "ask", "yes", "other"], ['R', 'M, left at "begun"'], ["N", "R", "M"]];

/** Faults that a few steps show, with the setting, the harm, and the shortest way to it. */
const SHOWN: [Fault, number, string, string[]][] = [
  ["keeps no record", 0, "R was read twice", ["R", "R"]],
  ["skips what it holds", 2, "a held input waits for ever", ["R", "N", "stop"]],
  ["throws with the framework", 0, "the host throws, and the sender gets nothing", ["the framework will fail", "R"]],
  ["treats all unfinished work as dead", 0, "a server that only started ended the run of a living one", ["R", "a second server starts"]],
  ["forgets a stop", 0, "a repeated stop ended something that came after it", ["stop all", "R", "stop all"]],
  ["asks twice about one call", 0, "the person was asked twice for one call", ["R", "ask, and report the call twice"]],
  ["takes two answers to one question", 0, "two answers to one question were taken", ["R", "ask", "no and yes in one"]],
  ["calls a dead run's call running", 3, "R is shown as working after its end", ["R", "ask", "yes", "the first server dies"]],
  ["writes into another run's events", 0, "a reader asks for a reload", ["R", "ask, and go on", "stop"]],
  ["forgets a call that the framework still holds", 5, "the framework waits for a call that nobody is asked about", ["R", "ask", "yes", "other"]],
  ["counts the time of an answered question", 1, "a kept answer was dropped, and its question had not run out", ["R", "ask", "yes", "the time of the first question passes"]],
  ["errs on what was reported meanwhile", 0, "a sender heard 'nobody knows' of a message that is accounted for", ["R", 'M at the second server, left at "begun"', "the second server only seems dead, and a slow one begins to recover", "go", "the slow one goes on"]],
  ["leaves a stopped run open after its last tool", 9, "a run waits, and nobody is asked", ["R", "ask", "other", "yes", "stop all", "tools end"]],
  ["keeps a lost tool on the list of a waiting run", 6, "R is shown as working, and its tool is gone", ["R", "ask", "other", "yes", "the first server dies"]],
  ["reports nothing about an ended run after a death", 6, "R is shown as working after its end", ["R", "ask", "other", "yes", "the time of the second question passes", "the first server dies"]],
  ["keeps the yes for a tool that waits inside until the pause is complete", 0, "a yes for a tool that waits inside was taken, and the tool never got it", ["R", "a tool asks from inside", "ask", "yes to the tool inside"]],
  ["goes on with some answers", 1, "a tool ran before every question was answered", ["R", "ask", "yes"]],
];

describe(`every sequence of a few steps, ${FULL ? "the full run" : "the normal run"}`, () => {
  for (const [index, setting] of SETTINGS.entries()) {
    const steps = FULL || index === 0 ? STEPS : 2;
    it(
      `${steps} steps: ${setting.name}`,
      () => {
        const found = search(setting, steps);
        if (STEPS > 3) console.log(`${setting.name}: ${found.sequences} sequences, ${found.states} states`);
        expect([...found.harms]).toEqual([]);
        expect(found.states).toBeGreaterThan(steps > 2 ? 100 : 10);
      },
      LIMIT,
    );
  }

  for (const start of STARTS) {
    it(
      `${AFTER_START} more after: ${start.join("; ")}`,
      () => {
        for (const setting of SETTINGS) {
          if (start.includes("other") && setting.calls.length < 2) continue;
          const found = search(setting, AFTER_START, [], start);
          if (STEPS > 3) console.log(`${setting.name}: ${found.sequences} sequences, ${found.states} states, after ${start.join("; ")}`);
          expect([setting.name, ...found.harms]).toEqual([setting.name]);
        }
      },
      LIMIT,
    );
  }

  for (const [fault, index, harm, way] of SHOWN) {
    it(
      `finds a host that ${fault}`,
      () => {
        const setting = SETTINGS[index];
        if (setting === undefined) throw new Error("no such setting");
        const open = FULL ? (way.length > 3 ? 2 : 3) : 1;
        const start = way.slice(0, Math.max(way.length - open, 0));
        expect([...search(setting, open, [fault], start).harms.keys()]).toContain(harm);
        // The harm has to come from the fault: without it the same steps are harmless.
        expect([...search(setting, 1, [], way.slice(0, -1)).harms]).toEqual([]);
      },
      LIMIT,
    );
  }
});
