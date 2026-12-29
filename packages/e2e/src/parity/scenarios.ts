/** The shared scenarios: what the user says, what the model answers, and what a user should see on every framework. */
import type { Expected } from "./compare.js";
import type { Conversation } from "./engines.js";
import { INPUT_TOKENS, OUTPUT_TOKENS, PICTURE, type Reply } from "./model.js";

export interface Scenario {
  title: string;
  conversation: Conversation;
  replies: Reply[];
  /** What the model answers when it speaks as the second agent: first a tool call, then the text. */
  helperReplies?: [Reply, Reply];
  /** Words that only the finished work or the user's answer brings: a request that holds them gets the last reply. */
  whenDone?: string;
  /** The view after each run. */
  expected: Expected[];
}

const ANSWER = "It is **21 degrees** in Turin, and the sun is out.";
const LOOKING = "Let me look that up.";
const QUESTION = "Celsius or Fahrenheit?";
const STARTED = "I have started it and will tell you.";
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
  question: {
    title: "The agent asks the user a question: the run waits, the user answers, the run goes on",
    conversation: { message: "What is the weather in Turin?", weather: () => "unused", answers: { question: QUESTION, answer: "Celsius" } },
    replies: [{ text: "One question first.", calls: [{ name: "ASK_USER", args: { question: QUESTION } }] }, { text: ANSWER }],
    whenDone: "Celsius",
    expected: [
      { ...base, timeline: [{ kind: "text", text: "One question first." }], ended: "waiting", finishReason: "paused", tokens: null, question: { waits: QUESTION } },
      { ...base, timeline: [{ kind: "text", text: "One question first." }, { kind: "text", text: ANSWER }], ended: "finished", finishReason: "stop", tokens: null, question: {} },
    ],
  },
  "helper-approval": {
    title: "The second agent's tool needs a yes: the run waits, the user approves, the run goes on",
    conversation: { message: "What is the weather in Turin?", weather: () => "21 degrees, sunny", helper: true, approval: "approve" },
    replies: [{ text: "I will ask the helper.", calls: [{ name: "GIVE_TO_HELPER", args: {} }] }, { text: "That is what the helper found." }],
    helperReplies: [{ calls: [CALL] }, { text: ANSWER }],
    expected: [
      { ...base, timeline: [card("no result", "")], ended: "waiting", finishReason: "paused", waitingFor: [{ kind: "approval", card: "weather" }], tokens: null, helper: { name: "helper" } },
      { ...base, timeline: [card("ok", null as never)], ended: "finished", finishReason: "stop", tokens: null, helper: { name: "helper", text: ANSWER } },
    ],
  },
  background: {
    title: "The agent starts work in the background, answers at once, and tells the result when the work is done",
    conversation: { message: "What is the weather in Turin?", weather: () => "21 degrees, sunny", helper: true, background: true },
    replies: [{ calls: [{ name: "GIVE_TO_HELPER", args: { inBackground: true } }] }, { text: STARTED }, { text: "The helper says: 21 degrees." }],
    helperReplies: [{ calls: [CALL] }, { text: ANSWER }],
    whenDone: "in Turin, and the sun is out",
    expected: [{ ...base, timeline: [], ended: "finished", finishReason: "stop", tokens: null, helper: { name: "helper", text: ANSWER } }],
  },
  late: {
    title: "A tool says that it has started; its result comes after the answer, in a second run",
    conversation: { message: "What is the weather in Turin?", weather: () => "Started.", late: "21 degrees, sunny" },
    replies: [{ text: LOOKING, calls: [CALL] }, { text: STARTED }, { text: ANSWER }],
    whenDone: "21 degrees, sunny",
    expected: [
      { ...base, timeline: [{ kind: "text", text: LOOKING }, card("ok", "Started."), { kind: "text", text: STARTED }], ended: "finished", finishReason: "stop", tokens: tokens(2), late: "Started." },
      { ...base, timeline: [{ kind: "text", text: LOOKING }, card("ok", "21 degrees, sunny"), { kind: "text", text: STARTED }, { kind: "text", text: ANSWER }], ended: "finished", finishReason: "stop", tokens: tokens(3), late: "21 degrees, sunny" },
    ],
  },
  edited: {
    title: "A tool that needs a yes: the user changes the city and says yes",
    conversation: {
      message: "What is the weather in Turin?",
      weather: (city) => {
        if (city !== "Oslo") throw new Error("The tool ran with the model's own city.");
        return "3 degrees, snow";
      },
      approval: "approve",
      edit: "Oslo",
    },
    replies: [{ text: LOOKING, calls: [CALL] }, { text: "Oslo has 3 degrees." }],
    expected: [
      { ...base, timeline: [{ kind: "text", text: LOOKING }, card("no result", "")], ended: "waiting", finishReason: "paused", waitingFor: [{ kind: "approval", card: "weather" }], tokens: tokens(1) },
      { ...base, timeline: [{ kind: "text", text: LOOKING }, card("ok", "3 degrees, snow", "Oslo"), { kind: "text", text: "Oslo has 3 degrees." }], ended: "finished", finishReason: "stop", tokens: tokens(2) },
    ],
  },
  silent: {
    title: "A tool, then the answer, in an app that hands over the events and says nothing itself",
    conversation: { message: "What is the weather in Turin?", weather: () => "21 degrees, sunny", silent: true },
    replies: [{ text: LOOKING, calls: [CALL] }, { text: ANSWER }],
    expected: [{ ...base, timeline: [{ kind: "text", text: LOOKING }, card("ok", "21 degrees, sunny"), { kind: "text", text: ANSWER }], ended: "finished", finishReason: "stop", tokens: tokens(2) }],
  },
  file: {
    title: "An answer with a picture that the model made",
    conversation: { message: "Draw the weather in Turin.", weather: () => "unused", draws: true },
    replies: [{ text: "Here is Turin in the sun.", makes: { mediaType: "image/png", data: PICTURE } }],
    expected: [{ ...base, timeline: [{ kind: "text", text: "Here is Turin in the sun." }, { kind: "file", type: "image", mediaType: "image/png", size: PICTURE.length }], ended: "finished", finishReason: "stop", tokens: tokens(1) }],
  },
  "token-limit": {
    title: "The answer is cut off, because the model may write no more",
    conversation: { message: "What is the weather in Turin?", weather: () => "unused" },
    // Only an engine that asks the model to go on gets the second one.
    replies: [{ text: "It is **21 degrees** in", cutOff: true }, { text: "Turin." }],
    expected: [{ ...base, timeline: [{ kind: "text", text: "It is **21 degrees** in" }], ended: "finished", finishReason: "token_limit", tokens: tokens(1) }],
  },
  "step-limit": {
    title: "The app allows one step, and the agent needs two",
    conversation: { message: "What is the weather in Turin?", weather: () => "21 degrees, sunny", steps: 1 },
    replies: [{ text: LOOKING, calls: [CALL] }, { text: "This reply is never asked for." }],
    expected: [{ ...base, timeline: [{ kind: "text", text: LOOKING }, card("ok", "21 degrees, sunny")], ended: "failed", finishReason: undefined, error: null, tokens: tokens(1) }],
  },
  "two-messages": {
    title: "A second message in the same conversation",
    conversation: { message: "What is the weather in Turin?", weather: () => "3 degrees, snow", then: "And in Oslo?" },
    replies: [{ text: ANSWER }, { after: "And in Oslo?", calls: [{ name: "weather", args: { city: "Oslo" } }] }, { text: "In Oslo it is **3 degrees**." }],
    whenDone: "3 degrees, snow",
    expected: [
      { ...base, timeline: [{ kind: "text", text: ANSWER }], ended: "finished", finishReason: "stop", tokens: tokens(1) },
      { ...base, timeline: [{ kind: "text", text: ANSWER }, card("ok", "3 degrees, snow", "Oslo"), { kind: "text", text: "In Oslo it is **3 degrees**." }], ended: "finished", finishReason: "stop", tokens: tokens(3) },
    ],
  },
  meanwhile: {
    title: "The user writes while the tool works, and the same run takes it in",
    conversation: { message: "What is the weather in Turin?", weather: () => "21 degrees, sunny", meanwhile: "In Fahrenheit, please." },
    replies: [{ text: LOOKING, calls: [CALL] }, { text: "This answer does not know the second message." }, { text: "It is **70 degrees Fahrenheit** in Turin." }],
    whenDone: "In Fahrenheit, please.",
    expected: [{ ...base, timeline: [{ kind: "text", text: LOOKING }, card("ok", "21 degrees, sunny"), { kind: "text", text: "It is **70 degrees Fahrenheit** in Turin." }], ended: "finished", finishReason: "stop", tokens: tokens(2) }],
  },
} as const satisfies Record<string, Scenario>;
