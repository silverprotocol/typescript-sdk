/**
 * For tests that name a question by its call: `approval_<call id>` stands for the id that the package gives the question that is
 * open for this call. Any other id goes through as it is.
 */
import { createOpenaiInput, type OpenaiGiven, type OpenaiPause } from "@silverprotocol/openai-agents";
import { expect } from "vitest";

const SHORT = /^approval_[^@]*$/;

/** `given` with the full ids of the questions that are open in `pause`. */
export function fullIds<G>(pause: OpenaiPause, given: G): G {
  const open = createOpenaiInput().openAsks(pause);
  const full = (askId: unknown): unknown => (typeof askId === "string" && SHORT.test(askId) ? (open.find(({ ask }) => `approval_${ask.toolCallId}` === askId)?.ask.askId ?? askId) : askId);
  const own = (one: unknown): unknown => (typeof one === "object" && one !== null && "askId" in one ? { ...one, askId: full(one.askId) } : one);
  if (!Array.isArray(given)) return given;
  return given.map((one: OpenaiGiven) => (typeof one === "object" && one !== null && Array.isArray(one.answers) ? { ...one, answers: one.answers.map(own) } : one)) as G;
}

/** The converter, which takes such short ids in what is given. */
export function shortIds(...options: Parameters<typeof createOpenaiInput>): ReturnType<typeof createOpenaiInput> {
  const own = createOpenaiInput(...options);
  return { ...own, check: (pause, given, host) => own.check(pause, fullIds(pause, given), host), answers: (pause, given, host) => own.answers(pause, fullIds(pause, given), host) };
}

/** The id of the question for a call, whatever its mark. A question of a hosted MCP server has none. */
export const askOf = (callId: string): string => expect.stringMatching(new RegExp(`^approval_${callId}(?:@[0-9a-f]{32})?$`)) as string;
