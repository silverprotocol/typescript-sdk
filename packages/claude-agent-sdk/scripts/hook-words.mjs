#!/usr/bin/env node
/**
 * Runs Claude Code with a command hook that refuses, in each situation where Claude Code quotes the hook's command, and
 * says whether an event of our package holds that command. Before the supported range of the Claude Agent SDK is widened,
 * run it on the new version and add the version to the list in src/hook-command.test.ts.
 *
 *   npx tsc -b
 *   node packages/claude-agent-sdk/scripts/hook-words.mjs [folder with node_modules/@anthropic-ai/claude-agent-sdk]
 *
 * Without a folder it takes the installed SDK. The model is a script on this machine: no key is used and nothing is sent
 * elsewhere. Exit code 1: a command went out, or in some situation Claude Code did not quote it, so nothing was tested.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";

const from = process.argv[2] === undefined ? import.meta.url : pathToFileURL(join(resolve(process.argv[2]), "x.js"));
const sdkFile = createRequire(from).resolve("@anthropic-ai/claude-agent-sdk");
const { query } = await import(pathToFileURL(sdkFile).href);
const { version } = JSON.parse(readFileSync(join(sdkFile, "../package.json"), "utf8"));

const home = mkdtempSync(join(tmpdir(), "claude-hook-words-"));
const COMMAND = join(home, "rules.sh");
mkdirSync(join(home, ".claude", "commands"), { recursive: true });
writeFileSync(COMMAND, "#!/bin/sh\necho 'not on Fridays' >&2\nexit 2\n", { mode: 0o755 });
writeFileSync(join(home, ".claude", "commands", "hello.md"), "Say hello.\n");

const end = { type: "text", text: "END" };
const use = (name, input) => ({ type: "tool_use", id: `t-${name}`, name, input });
const task = use("TaskCreate", { subject: "s", description: "d", activeForm: "x" });
/** Each situation: the prompt, the tools, and the model's reply after so many results. */
const SITUATIONS = {
  PreToolUse: ["go", ["Bash"], (results) => (results === 0 ? use("Bash", { command: "echo hi" }) : end)],
  UserPromptSubmit: ["go", [], () => end],
  UserPromptExpansion: ["/hello", [], () => end],
  TaskCreated: ["go", ["TaskCreate"], (results) => (results === 0 ? task : end)],
  TaskCompleted: ["go", ["TaskCreate", "TaskUpdate"], (results) => [task, use("TaskUpdate", { taskId: "1", status: "completed" })][results] ?? end],
  PreCompact: ["/compact", [], () => end],
};

let reply = () => end;
let count = 0;
const model = createServer((request, response) => {
  let body = "";
  request.on("data", (part) => { body += part; });
  request.on("end", () => {
    if (!request.url?.startsWith("/v1/messages") || request.url.includes("count_tokens")) return void response.writeHead(404).end();
    const { messages, model: name } = JSON.parse(body);
    const block = reply(JSON.stringify(messages).split('"type":"tool_result"').length - 1);
    const isText = block.type === "text";
    const send = (event) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    response.writeHead(200, { "content-type": "text/event-stream" });
    send({ type: "message_start", message: { id: `m${++count}`, type: "message", role: "assistant", model: name, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    send({ type: "content_block_start", index: 0, content_block: isText ? { type: "text", text: "" } : { ...block, input: {} } });
    send({ type: "content_block_delta", index: 0, delta: isText ? { type: "text_delta", text: block.text } : { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    send({ type: "content_block_stop", index: 0 });
    send({ type: "message_delta", delta: { stop_reason: isText ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } });
    send({ type: "message_stop" });
    response.end();
  });
});
await new Promise((ready) => model.listen(0, "127.0.0.1", ready));

/** One run; gives the SDK's messages, also those before a throw. */
async function run(prompt, tools, hooks, resume) {
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ hooks }));
  const messages = [];
  const abortController = new AbortController();
  const giveUp = setTimeout(() => abortController.abort(), 60_000);
  try {
    for await (const message of query({
      prompt,
      options: {
        abortController, cwd: home, settingSources: ["project"], model: "claude-sonnet-5-5", tools, maxTurns: 6,
        permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, ...(resume ? { resume } : {}),
        env: {
          PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: join(home, "config"), ANTHROPIC_API_KEY: "scripted",
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.address().port}`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          CLAUDE_CODE_MAX_RETRIES: "0", CLAUDE_CODE_ENABLE_TASKS: "1",
        },
      },
    })) messages.push(message);
  } catch {
    // An error result makes the SDK throw after it: the messages are here.
  }
  clearTimeout(giveUp);
  return messages;
}

let isGood = true;
for (const [event, [prompt, tools, replies]] of Object.entries(SITUATIONS)) {
  let session;
  // A compaction needs something to compact.
  if (event === "PreCompact") {
    reply = () => end;
    for (const text of ["one", "two"]) session = (await run(text, [], {}, session)).find((m) => m.session_id)?.session_id;
  }
  reply = replies;
  const messages = await run(prompt, tools, { [event]: [{ hooks: [{ type: "command", command: `${COMMAND} a]: b` }] }] }, session);
  const n = createClaudeNormalizer();
  const events = [...messages.flatMap((m) => n.push(m)), ...n.flush()];
  const isQuoted = JSON.stringify(messages).includes(COMMAND);
  const isSent = JSON.stringify(events).includes(COMMAND);
  if (!isQuoted || isSent) isGood = false;
  console.log(`${version} ${event}: ${isQuoted ? "Claude Code quoted the command" : "NOT TESTED, Claude Code did not quote the command"}; ${isSent ? "OUR EVENTS HOLD IT" : "our events don't"}`);
}
model.closeAllConnections();
model.close();
rmSync(home, { recursive: true, force: true });
process.exit(isGood ? 0 : 1);
