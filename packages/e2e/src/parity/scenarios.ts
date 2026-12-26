/** The shared scenarios: what the user says, what the model answers, and what a user should see on every framework. */
import type { Expected } from "./compare.js";
import type { Conversation } from "./engines.js";
import { INPUT_TOKENS, OUTPUT_TOKENS, type Reply } from "./model.js";

export interface Scenario {
  title: string;
  conversation: Conversation;
  replies: Reply[];
  /** What the model answers when it speaks as the second agent: first a tool call, then the text. */
  helperReplies?: [Reply, Reply];
  /** The view after each run. */
  expected: Expected[];
}

const ANSWER = "It is **21 degrees** in Turin, and the sun is out.";
const LOOKING = "Let me look that up.";
const CALL = { name: "weather", args: { city: "Turin" } };
const card = (status: string, result: string | null, city = "Turin") => ({ kind: "tool" as const, name: "weather", input: { city }, status, result });
const tokens = (modelCalls: number) => ({ input: modelCalls * INPUT_TOKENS, output: modelCalls * OUTPUT_TOKENS });
const base = { finishedTooEarly: 0, error: undefined, sources: [], waitingFor: [], models: "one" as const, needsResync: false };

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
  parallel: {
    title: "Two tools at once, then the answer",
    conversation: { message: "What is the weather in Turin and in Oslo?", weather: (city) => (city === "Oslo" ? "3 degrees, snow" : "21 degrees, sunny") },
    replies: [{ text: LOOKING, calls: [CALL, { name: "weather", args: { city: "Oslo" } }] }, { text: "Turin has 21 degrees and Oslo has 3." }],
    expected: [{ ...base, timeline: [{ kind: "text", text: LOOKING }, card("ok", "21 degrees, sunny"), card("ok", "3 degrees, snow", "Oslo"), { kind: "text", text: "Turin has 21 degrees and Oslo has 3." }], ended: "finished", finishReason: "stop", tokens: tokens(2) }],
  },
  denied: {
    title: "A tool that needs a yes: the user says no, the run goes on",
    conversation: { message: "What is the weather in Turin?", weather: () => { throw new Error("The tool ran without permission."); }, approval: "deny" },
    replies: [{ text: LOOKING, calls: [CALL] }, { text: "I will not look it up, then." }],
    expected: [
      { ...base, timeline: [{ kind: "text", text: LOOKING }, card("no result", "")], ended: "waiting", finishReason: "paused", waitingFor: [{ kind: "approval", card: "weather" }], tokens: tokens(1) },
      { ...base, timeline: [{ kind: "text", text: LOOKING }, card("denied", null), { kind: "text", text: "I will not look it up, then." }], ended: "finished", finishReason: "stop", tokens: tokens(2) },
    ],
  },
  thinking: {
    title: "The model thinks, then answers",
    conversation: { message: "What is the weather in Turin?", weather: () => "unused", thinks: true },
    replies: [{ thinking: "The user asks about Turin. It is summer there.", text: ANSWER }],
    expected: [{ ...base, timeline: [{ kind: "thinking", text: "The user asks about Turin. It is summer there." }, { kind: "text", text: ANSWER }], ended: "finished", finishReason: "stop", tokens: tokens(1) }],
  },
  refused: {
    title: "The model's server refuses the request",
    conversation: { message: "What is the weather in Turin?", weather: () => "unused" },
    replies: [{ refuse: "The model is not available for this account." }],
    expected: [{ ...base, timeline: [], ended: "failed", finishReason: undefined, error: "The model is not available for this account.", models: "any", tokens: null }],
  },
  cancel: {
    title: "The user stops the answer in the middle",
    conversation: { message: "What is the weather in Turin?", weather: () => "unused", cancels: true },
    replies: [{ text: ANSWER, hangs: true }],
    expected: [{ ...base, timeline: [{ kind: "text", text: "It is " }], ended: "cancelled", finishReason: undefined, tokens: null }],
  },
  picture: {
    title: "A tool that returns a picture, then the answer",
    conversation: { message: "Show me Turin.", weather: () => "The view from the hill.", picture: true },
    replies: [{ text: LOOKING, calls: [CALL] }, { text: "This is Turin from the hill." }],
    expected: [{ ...base, timeline: [{ kind: "text", text: LOOKING }, { ...card("ok", "The view from the hill."), pictures: 1 }, { kind: "text", text: "This is Turin from the hill." }], ended: "finished", finishReason: "stop", tokens: tokens(2) }],
  },
  sources: {
    title: "An answer that names its source",
    conversation: { message: "What is the weather in Turin?", weather: () => "unused" },
    replies: [{ text: ANSWER, source: { url: "https://example.org/turin", title: "Turin today" } }],
    expected: [{ ...base, timeline: [{ kind: "text", text: ANSWER }], ended: "finished", finishReason: "stop", sources: ["https://example.org/turin"], tokens: tokens(1) }],
  },
  helper: {
    title: "The agent gives the work to a second agent",
    conversation: { message: "What is the weather in Turin?", weather: () => "21 degrees, sunny", helper: true },
    replies: [{ text: "I will ask the helper.", calls: [{ name: "GIVE_TO_HELPER", args: {} }] }, { text: "That is what the helper found." }],
    helperReplies: [{ calls: [CALL] }, { text: ANSWER }],
    expected: [{ ...base, timeline: [], ended: "finished", finishReason: "stop", tokens: null, helper: { name: "helper", text: ANSWER } }],
  },
} as const satisfies Record<string, Scenario>;
