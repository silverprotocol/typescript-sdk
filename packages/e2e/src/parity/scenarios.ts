/** The shared scenarios: what the user says, what the model answers, and what a user should see on every framework. */
import type { View } from "./client.js";
import type { Conversation } from "./engines.js";
import { INPUT_TOKENS, OUTPUT_TOKENS, type Reply } from "./model.js";

export interface Scenario {
  title: string;
  conversation: Conversation;
  replies: Reply[];
  /** The view after each run. `models` is only checked for being there: each engine asks for a model of its own. */
  expected: Array<Omit<View, "models"> & { models: "one" }>;
}

const ANSWER = "It is **21 degrees** in Turin, and the sun is out.";
const LOOKING = "Let me look that up.";
const CALL = { name: "weather", args: { city: "Turin" } };
const card = (status: string, result: string) => ({ kind: "tool" as const, name: "weather", input: { city: "Turin" }, status, result });
const tokens = (modelCalls: number) => ({ input: modelCalls * INPUT_TOKENS, output: modelCalls * OUTPUT_TOKENS });
const base = { finishedTooEarly: 0, waitingFor: [], models: "one" as const, needsResync: false };

export const SCENARIOS = {
  text: {
    title: "A plain answer",
    conversation: { message: "What is the weather in Turin?", weather: () => "unused" },
    replies: [{ text: ANSWER }],
    expected: [{ ...base, timeline: [{ kind: "text", text: ANSWER }], ended: "finished", finishReason: "stop", tokens: tokens(1) }],
  },
  tool: {
    title: "A tool, then the answer",
    conversation: { message: "What is the weather in Turin?", weather: () => "21 degrees, sunny" },
    replies: [{ text: LOOKING, calls: [CALL] }, { text: ANSWER }],
    expected: [{ ...base, timeline: [{ kind: "text", text: LOOKING }, card("ok", "21 degrees, sunny"), { kind: "text", text: ANSWER }], ended: "finished", finishReason: "stop", tokens: tokens(2) }],
  },
  "tool-error": {
    title: "A tool that fails, then the answer",
    conversation: { message: "What is the weather in Turin?", weather: () => { throw new Error("The weather service is down."); } },
    replies: [{ text: LOOKING, calls: [CALL] }, { text: "I could not reach the weather service." }],
    expected: [{ ...base, timeline: [{ kind: "text", text: LOOKING }, card("error", "The weather service is down."), { kind: "text", text: "I could not reach the weather service." }], ended: "finished", finishReason: "stop", tokens: tokens(2) }],
  },
  approval: {
    title: "A tool that needs a yes: the run waits, the user approves, the run goes on",
    conversation: { message: "What is the weather in Turin?", weather: () => "21 degrees, sunny", approval: "approve" },
    replies: [{ text: LOOKING, calls: [CALL] }, { text: ANSWER }],
    expected: [
      { ...base, timeline: [{ kind: "text", text: LOOKING }, card("no result", "")], ended: "waiting", finishReason: "paused", waitingFor: [{ kind: "approval", card: "weather" }], tokens: tokens(1) },
      { ...base, timeline: [{ kind: "text", text: LOOKING }, card("ok", "21 degrees, sunny"), { kind: "text", text: ANSWER }], ended: "finished", finishReason: "stop", tokens: tokens(2) },
    ],
  },
} as const satisfies Record<string, Scenario>;
