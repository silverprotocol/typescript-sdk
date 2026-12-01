// capture.mjs <adk env dir> <out dir>
// A remote A2A peer's stream, handed to ADK's real RemoteA2AAgent through its
// `client` option and run by a real InMemoryRunner. Every yielded ADK event is
// written as JSON (the cassette boundary). No facet runs here.
// Streams (the peer's chunks, in order):
//   user-other   task, artifact chunk "Hel" (partial), Message role user "Hello", final status "Done."
//   user-same    the same with Message role user "Hel"
//   no-message   task, artifact chunk "Hel", final status "Done."  (the true aggregate alone)
//   agent-same   the same as user-same with Message role agent "Hel"
//   user-empty   the same as user-same with Message role user and no parts (parts: [])
//   agent-more     agent-same, then an appended art-1 chunk "lo" (not the last), final status
//   agent-newtext  agent-same, then a replacing art-1 chunk "Bye" (the last), final status
//   agent-otherart agent-same, then an art-2 chunk "Bye" (the last), final status
//   agent-replace  agent-same, then a replacing art-1 chunk "Bye" (not the last), final status
//   agent-reseed   agent-same, then a replacing art-1 chunk "X" (not the last) and a replacing art-1 chunk "HelX!" (the last), final status
//   agent-same-parallel  agent-same, with the RemoteA2AAgent the only sub-agent of a ParallelAgent "fan_out"
//   agent-empty    task, chunk "Hel", Message role agent and no parts (parts: []), final status
//   agent-twoart   task, an art-1 chunk "Hel" and an art-2 chunk "Sky" (neither the last), Message role agent "HelSky", final status
//   user-more      user-same, then an appended art-1 chunk "lo" (not the last), final status
//   agent-message-task  agent-same, then a Task restating art-1 "Hel", final status
//   agent-newart   agent-same, then a replacing art-1 chunk "Bye" (the last), an art-3 chunk "X" and a replacing art-3 chunk "Xy" (the last), final status
//   agent-task     task, chunk "Hel", a Task restating art-1 "Hel", an appended art-1 chunk "lo", a Task restating art-1 "Hello", final status
//   agent-task-diverge  task, chunk "Hel", an appended art-1 chunk "lo", a Task restating art-1 as "Help me", final status
// Streams built per peer (its own task and context ids), each as the literals below say:
//   agent-task-twice, agent-message-task-hello, agent-message-twice: "Hel", then two restatements "Hello" (Tasks, a Message and a Task, or Messages)
//   agent-after-append-last, agent-after-replace-last: "Hel", a last chunk appending "lo" or replacing with "Bye", then a Message restating it
//   agent-status-between: "Hel", a working status with the message "Thinking", an appended "lo"
//   agent-othertext: "Hel", then a Message with other text; otherart-nomsg: "Hel", then a second artifact's last chunk "Bye"
//   agent-same-nofinal: agent-same with a final status that has no message; agent-adkpartial: agent-same, then "lo" marked adk_partial
//   agent-adkpartial-replace: agent-same, then a replacing chunk "Bye" (not the last) marked adk_partial
//   user-replace-last: "Hel", a user Message "Hel", a last chunk replacing with "Hello"
//   agent-more-parallel, agent-replace-parallel, user-agent-parallel: under a ParallelAgent "fan_out"
//   two-agents-same, two-agents-prefix: a SequentialAgent "seq" of remote_a and remote_b, the first ending with a final status that has no message
//   twin-parallel: a ParallelAgent of two SequentialAgents, each holding a RemoteA2AAgent "remote_helper" with equal task and artifact ids
//   user-replace-twice: "Hel", a user Message, then "Bye" replacing the artifact twice (the second its last)
//   message-tail-append, message-tail-append-last, message-same-append-last: an agent Message "Hello" or "Hel", then an appended chunk ("!", or " world" as the last)
//   task-status-twice, task-status-append: Tasks restating "Hel" with a working status message, twice, or around an appended "lo"
//   end-of-kept: "Searching. Done.", an agent Message restating it, an agent Message "Done.", a final status with no message
//   status-user-final: a working status "Done", then a user Message, then the final status
//   marked-append: "Hel", an appended chunk "XX" marked adk_partial, then an appended last chunk "lo"
//   status-after-message: "Hello", an agent Message restating it, then a working status
//   marked-replace-unequal: "Hello", an agent Message restating it, then a replacing chunk "By" marked adk_partial
//   data-part, data-part-nomsg, file-part, file-part-nomsg: a chunk with a text part and a data or file part, with or without an agent Message
//   twin-order: twin-parallel where the right branch streams three working statuses, so the left's aggregate arrives while the right's window is open
//   restart-after-message: "Hel", an agent Message, then "Bye" replacing, "XX" appended and marked adk_partial, "!" appended as the last
//   task-clears-aggregation: "Hel", a Task restating it, then "lo" appended, "XX" appended and marked adk_partial, "!" appended as the last
//   two-artifacts-same-text: "Hel" in art-1, "He" and an appended last "l" in art-2, then an appended last "lo" in art-1
//   task-status-then-message: a Task restating "Hel", a working status "Thinking", an agent Message "Thinking"
//   two-artifact-tasks: "Hel", a Task restating it, "Sky" in art-2, a Task restating both
//   two-artifact-message-replace: "Hel", "Sky" in art-2, a Message "HelSky", "Bye" replacing art-1, a Message "Bye", a final status with no message
//   custom-metadata-chunk: agent-same, with adk_custom_metadata on the chunk's event-level metadata
//   task-status-final-twice: a Task with a status message, a final status, then another Task and another final status
//   task-append-replace-last: a Task restating "Hel", an appended "Q", then "Hel" replacing as the last chunk
//   file-part-append-marked: "Hel", a Task restating it, an appended chunk with a file part, an appended chunk marked adk_partial
//   status-between-final: "The answer is 42.", a working status, an appended " Done."
//   status-last-other-replace: "Hel", a working status, an appended last "lo", then "lo" as the last chunk of art-2
//   status-task-grown: "Hel", a working status, an appended "lo", a Task restating "Hello" with a status message
//   status-two-tasks: "Hel", a working status, then two Tasks restating "Hello"
//   custom-metadata-relay-prefix: custom-metadata-chunk with an adk_custom_metadata key that starts "a2a:"
//   citation-chunk: agent-same, with adk_citation_metadata on the chunk's event-level metadata
//   thought-chunk: a chunk whose text part "hm" is marked adk_thought, then a text part "Hel"; an agent Message "Hel"
//   file-last-then-append: "Hel" and a file part as an appended last chunk, an appended "X", an agent Message "X"
//   file-final-then-append: "Hel" and a file part, a final status "Mid.", an appended "X", an agent Message "X", a final status
//   two-tasks-one-artifact: "Hello" in task-1's art-1, then "Hel" and an appended last "lo" in task-2's art-1, an agent Message "Hello" on task-2
//   replace-last-after-message: "Hel", an agent Message "Hel", then "Hel" replacing as the last chunk
//   marked-task: "Hel", a Task restating it with adk_partial in its metadata, an appended "lo", an agent Message "Hello"
//   replace-last-message-append-last: "Hel" as the last chunk, an agent Message "Hel", an appended last "Hel"
//   two-tasks-equal-text: "Hel" in task-1, "Bye" as task-2's last chunk, an appended "Hel" in task-1, an agent Message "Hel"
//   replace-then-message: "Hel", "Bye" replacing (not the last), an agent Message "Bye"
//   task-then-append-message: "Hel", a Task restating it, an appended "lo", an agent Message "lo"
//   two-tasks-append-last: "Hel" in task-2's art-1, then "Hello" appended as task-1's last chunk, and no Message
//   two-agents-same-ids: two-agents-same with equal task, context and artifact ids; remote_b appends a last "Hel", then an agent Message "Hel"
import { createRequire } from "node:module";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
const [ENV, OUT] = process.argv.slice(2);
const req = createRequire(join(ENV, "package.json"));
const adk = req("@google/adk");
const version = req("@google/adk/package.json").version;
const T = "task-1", C = "ctx-1";
const text = (t) => [{ kind: "text", text: t }];
const task = { kind: "task", id: T, contextId: C, status: { state: "working" } };
const chunk = { kind: "artifact-update", taskId: T, contextId: C, artifact: { artifactId: "art-1", parts: text("Hel") }, append: false, lastChunk: false };
const message = (role, t) => ({ kind: "message", messageId: "msg-1", role, parts: t === undefined ? [] : text(t), taskId: T, contextId: C });
const restated = (t) => ({ ...task, artifacts: [{ artifactId: "art-1", parts: text(t) }] });
const final = { kind: "status-update", taskId: T, contextId: C, final: true, status: { state: "completed", message: { kind: "message", messageId: "msg-2", role: "agent", parts: text("Done.") } } };
const streams = {
  "user-other": [task, chunk, message("user", "Hello"), final],
  "user-same": [task, chunk, message("user", "Hel"), final],
  "no-message": [task, chunk, final],
  "agent-same": [task, chunk, message("agent", "Hel"), final],
  "user-empty": [task, chunk, message("user", undefined), final],
  "agent-more": [task, chunk, message("agent", "Hel"), { ...chunk, artifact: { artifactId: "art-1", parts: text("lo") }, append: true, lastChunk: false }, final],
  "agent-newtext": [task, chunk, message("agent", "Hel"), { ...chunk, artifact: { artifactId: "art-1", parts: text("Bye") }, append: false, lastChunk: true }, final],
  "agent-same-parallel": [task, chunk, message("agent", "Hel"), final],
  "agent-empty": [task, chunk, message("agent", undefined), final],
  "agent-replace": [task, chunk, message("agent", "Hel"), { ...chunk, artifact: { artifactId: "art-1", parts: text("Bye") }, append: false, lastChunk: false }, final],
  "agent-reseed": [task, chunk, message("agent", "Hel"), { ...chunk, artifact: { artifactId: "art-1", parts: text("X") }, append: false, lastChunk: false }, { ...chunk, artifact: { artifactId: "art-1", parts: text("HelX!") }, append: false, lastChunk: true }, final],
  "user-more": [task, chunk, message("user", "Hel"), { ...chunk, artifact: { artifactId: "art-1", parts: text("lo") }, append: true, lastChunk: false }, final],
  "agent-message-task": [task, chunk, message("agent", "Hel"), restated("Hel"), final],
  "agent-newart": [task, chunk, message("agent", "Hel"), { ...chunk, artifact: { artifactId: "art-1", parts: text("Bye") }, append: false, lastChunk: true }, { ...chunk, artifact: { artifactId: "art-3", parts: text("X") }, append: false, lastChunk: false }, { ...chunk, artifact: { artifactId: "art-3", parts: text("Xy") }, append: false, lastChunk: true }, final],
  "agent-task": [task, chunk, restated("Hel"), { ...chunk, artifact: { artifactId: "art-1", parts: text("lo") }, append: true, lastChunk: false }, restated("Hello"), final],
  "agent-task-diverge": [task, chunk, { ...chunk, artifact: { artifactId: "art-1", parts: text("lo") }, append: true, lastChunk: false }, restated("Help me"), final],
  "agent-twoart": [task, chunk, { ...chunk, artifact: { artifactId: "art-2", parts: text("Sky") } }, message("agent", "HelSky"), final],
  "agent-otherart": [task, chunk, message("agent", "Hel"), { ...chunk, artifact: { artifactId: "art-2", parts: text("Bye") }, append: false, lastChunk: true }, final],
};
mkdirSync(OUT, { recursive: true });
for (const [name, chunks] of Object.entries(streams)) {
  const client = { async *sendMessageStream() { for (const c of chunks) yield structuredClone(c); }, async sendMessage() { throw new Error("streaming only"); } };
  const peer = new adk.RemoteA2AAgent({ name: "remote_helper", description: "remote", client });
  const agent = name.endsWith("-parallel") ? new adk.ParallelAgent({ name: "fan_out", subAgents: [peer] }) : peer;
  const runner = new adk.InMemoryRunner({ agent, appName: "relay" });
  const sess = await runner.sessionService.createSession({ appName: runner.appName, userId: "u" });
  const events = [];
  for await (const ev of runner.runAsync({ userId: "u", sessionId: sess.id, newMessage: { role: "user", parts: [{ text: "ask the peer" }] } })) events.push(JSON.parse(JSON.stringify(ev)));
  writeFileSync(join(OUT, `${name}.${version}.native.json`), JSON.stringify(events, null, 1) + "\n");
  console.log(version, name, events.length, events.map((e) => `${e.author}/${e.content?.role ?? "-"}/${e.partial}:${(e.content?.parts ?? []).map((p) => p.text).join("|")}`).join("  "));
}

const peer = (T, C = "ctx-1") => {
  const task = { kind: "task", id: T, contextId: C, status: { state: "working" } };
  const chunk = (art, t, append, lastChunk, metadata) => ({ kind: "artifact-update", taskId: T, contextId: C, artifact: { artifactId: art, parts: text(t), ...(metadata ? { metadata } : {}) }, append, lastChunk });
  const message = (role, t, id = "msg-1") => ({ kind: "message", messageId: id, role, parts: text(t), taskId: T, contextId: C });
  const midTask = (arts) => ({ kind: "task", id: T, contextId: C, status: { state: "working" }, artifacts: arts.map(([id, t]) => ({ artifactId: id, parts: text(t) })) });
  const status = (t) => ({ kind: "status-update", taskId: T, contextId: C, final: false, status: { state: "working", message: { kind: "message", messageId: "msg-s", role: "agent", parts: text(t) } } });
  const final = { kind: "status-update", taskId: T, contextId: C, final: true, status: { state: "completed", message: { kind: "message", messageId: "msg-2", role: "agent", parts: text("Done.") } } };
  const finalBare = { kind: "status-update", taskId: T, contextId: C, final: true, status: { state: "completed" } };
  return { task, chunk, message, midTask, status, final, finalBare };
};
const p = peer("task-1");
const H = p.chunk("art-1", "Hel", false, false);
const peerStreams = {
  // two restatements "Hello" after "Hel"
  "agent-task-twice": [p.task, H, p.midTask([["art-1", "Hello"]]), p.midTask([["art-1", "Hello"]]), p.final],
  "agent-message-task-hello": [p.task, H, p.message("agent", "Hello"), p.midTask([["art-1", "Hello"]]), p.final],
  "agent-message-twice": [p.task, H, p.message("agent", "Hello"), p.message("agent", "Hello", "msg-3"), p.final],
  // a restatement after the artifact's last chunk
  "agent-after-append-last": [p.task, H, p.chunk("art-1", "lo", true, true), p.message("agent", "Hello"), p.final],
  "agent-after-replace-last": [p.task, H, p.chunk("art-1", "Bye", false, true), p.message("agent", "Bye"), p.final],
  // a status message between chunks, other text, a second artifact with no Message
  "agent-status-between": [p.task, H, p.status("Thinking"), p.chunk("art-1", "lo", true, false), p.final],
  "agent-othertext": [p.task, H, p.message("agent", "Working on it"), p.final],
  "otherart-nomsg": [p.task, H, p.chunk("art-2", "Bye", false, true), p.final],
  // a final status with no message, a chunk marked adk_partial
  "agent-same-nofinal": [p.task, H, p.message("agent", "Hel"), p.finalBare],
  "agent-adkpartial": [p.task, H, p.message("agent", "Hel"), p.chunk("art-1", "lo", true, false, { adk_partial: true }), p.final],
  "agent-adkpartial-replace": [p.task, H, p.message("agent", "Hel"), p.chunk("art-1", "Bye", false, false, { adk_partial: true }), p.final],
  // a replacing last chunk after a user Message
  "user-replace-last": [p.task, H, p.message("user", "Hel"), p.chunk("art-1", "Hello", false, true), p.final],
  // under a ParallelAgent
  "agent-more-parallel": { parallel: true, chunks: [p.task, H, p.message("agent", "Hel"), p.chunk("art-1", "lo", true, false), p.final] },
  "agent-replace-parallel": { parallel: true, chunks: [p.task, H, p.message("agent", "Hel"), p.chunk("art-1", "Bye", false, false), p.final] },
  "user-agent-parallel": { parallel: true, chunks: [p.task, H, p.message("user", "Q"), p.message("agent", "Hel", "msg-3"), p.final] },
};
// A SequentialAgent "seq" of remote_a and remote_b, each with its own client.
const a = peer("task-1"), b = peer("task-2", "ctx-2");
const seqStreams = {
  "two-agents-same": [[a.task, a.chunk("art-1", "Hel", false, false), a.midTask([["art-1", "Hel"]]), a.finalBare], [b.task, b.midTask([["art-1", "Hel"]]), b.final]],
  "two-agents-prefix": [[a.task, a.chunk("art-1", "Hel", false, false), a.message("agent", "Hel"), a.finalBare], [b.task, b.midTask([["art-1", "Hello from B"]]), b.final]],
};
// Two same-named RemoteA2AAgents in two ParallelAgent branches, with equal task and artifact ids.
const twinStreams = {
  "twin-parallel": [[p.task, H, p.message("agent", "Hel"), p.final], [p.task, p.chunk("art-1", "Zed", false, false), p.final]],
};
const clientOf = (chunks) => ({ async *sendMessageStream() { for (const c of chunks) yield structuredClone(c); }, async sendMessage() { throw new Error("streaming only"); } });
const remote = (name, chunks) => new adk.RemoteA2AAgent({ name, description: "remote", client: clientOf(chunks) });
async function run(name, agent) {
  const runner = new adk.InMemoryRunner({ agent, appName: "relay" });
  const sess = await runner.sessionService.createSession({ appName: runner.appName, userId: "u" });
  const events = [];
  for await (const ev of runner.runAsync({ userId: "u", sessionId: sess.id, newMessage: { role: "user", parts: [{ text: "ask the peer" }] } })) events.push(JSON.parse(JSON.stringify(ev)));
  writeFileSync(join(OUT, `${name}.${version}.native.json`), JSON.stringify(events, null, 1) + "\n");
  console.log(version, name, events.map((e) => `${e.author}@${e.branch ?? "-"}/${e.partial}/${e.turnComplete}:${(e.content?.parts ?? []).map((x) => x.text).join("|")}`).join("  "));
}
for (const [name, s] of Object.entries(peerStreams)) {
  const { parallel, chunks } = Array.isArray(s) ? { chunks: s } : s;
  const r = remote("remote_helper", chunks);
  await run(name, parallel ? new adk.ParallelAgent({ name: "fan_out", subAgents: [r] }) : r);
}
for (const [name, [ca, cb]] of Object.entries(seqStreams)) await run(name, new adk.SequentialAgent({ name: "seq", subAgents: [remote("remote_a", ca), remote("remote_b", cb)] }));
for (const [name, [ca, cb]] of Object.entries(twinStreams)) {
  await run(name, new adk.ParallelAgent({ name: "fan_out", subAgents: [new adk.SequentialAgent({ name: "left", subAgents: [remote("remote_helper", ca)] }), new adk.SequentialAgent({ name: "right", subAgents: [remote("remote_helper", cb)] })] }));
}

// More peer streams, each with its own message ids; their helpers are scoped to this block.
{
  const T = "task-1", C = "ctx-1";
  const task = { kind: "task", id: T, contextId: C, status: { state: "working" } };
  const chunk = (art, parts, append, lastChunk, metadata) => ({ kind: "artifact-update", taskId: T, contextId: C, artifact: { artifactId: art, parts: typeof parts === "string" ? text(parts) : parts, ...(metadata ? { metadata } : {}) }, append, lastChunk });
  let mid = 0; const message = (role, t) => ({ kind: "message", messageId: `msg-${++mid}`, role, parts: text(t), taskId: T, contextId: C });
  const midTask = (arts, status) => ({ kind: "task", id: T, contextId: C, status: { state: "working", ...(status ? { message: { kind: "message", messageId: `st-${++mid}`, role: "agent", parts: text(status) } } : {}) }, artifacts: arts.map(([id, t]) => ({ artifactId: id, parts: text(t) })) });
  const status = (t) => ({ kind: "status-update", taskId: T, contextId: C, final: false, status: { state: "working", message: { kind: "message", messageId: `s-${++mid}`, role: "agent", parts: text(t) } } });
  const final = { kind: "status-update", taskId: T, contextId: C, final: true, status: { state: "completed", message: { kind: "message", messageId: "fin", role: "agent", parts: text("Done.") } } };
  const finalBare = { kind: "status-update", taskId: T, contextId: C, final: true, status: { state: "completed" } };
  const H = chunk("art-1", "Hel", false, false);
  const moreStreams = {
    "user-replace-twice": [task, H, message("user", "Q"), chunk("art-1", "Bye", false, false), chunk("art-1", "Bye", false, true), final],
    "message-tail-append": [task, H, message("agent", "Hello"), chunk("art-1", "!", true, false), final],
    "message-tail-append-last": [task, H, message("agent", "Hello"), chunk("art-1", " world", true, true), final],
    "message-same-append-last": [task, H, message("agent", "Hel"), chunk("art-1", " world", true, true), final],
    "task-status-twice": [task, H, midTask([["art-1", "Hel"]], "Thinking"), midTask([["art-1", "Hel"]], "Still thinking"), final],
    "task-status-append": [task, H, midTask([["art-1", "Hel"]], "Thinking"), chunk("art-1", "lo", true, false), midTask([["art-1", "Hello"]], "Thinking"), final],
    "end-of-kept": [task, chunk("art-1", "Searching. Done.", false, false), message("agent", "Searching. Done."), message("agent", "Done."), finalBare],
    "status-user-final": [task, status("Done"), message("user", "Q"), final],
    "marked-append": [task, H, chunk("art-1", "XX", true, false, { adk_partial: true }), chunk("art-1", "lo", true, true), final],
    "status-after-message": [task, chunk("art-1", "Hello", false, false), message("agent", "Hello"), status("T"), final],
    "marked-replace-unequal": [task, chunk("art-1", "Hello", false, false), message("agent", "Hello"), chunk("art-1", "By", false, false, { adk_partial: true }), final],
    "data-part": [task, chunk("art-1", [{ kind: "text", text: "Hel" }, { kind: "data", data: { n: 1 } }], false, false), message("agent", "Hel"), final],
    "file-part": [task, chunk("art-1", [{ kind: "text", text: "Hel" }, { kind: "file", file: { uri: "https://example.com/a.png", mimeType: "image/png" } }], false, false), message("agent", "Hel"), final],
    "file-part-nomsg": [task, chunk("art-1", [{ kind: "text", text: "Hel" }, { kind: "file", file: { uri: "https://example.com/a.png", mimeType: "image/png" } }], false, false), final],
    "data-part-nomsg": [task, chunk("art-1", [{ kind: "text", text: "Hel" }, { kind: "data", data: { n: 1 } }], false, false), final],
  };
  const moreTwins = {
    "twin-order": [[task, H, message("agent", "Hel"), final], [task, chunk("art-1", "Zed", false, false), status("w"), status("w2"), status("w3"), final]],
  };
  for (const [name, chunks] of Object.entries(moreStreams)) await run(name, remote("remote_helper", chunks));
  for (const [name, [ca, cb]] of Object.entries(moreTwins)) await run(name, new adk.ParallelAgent({ name: "fan_out", subAgents: [new adk.SequentialAgent({ name: "left", subAgents: [remote("remote_helper", ca)] }), new adk.SequentialAgent({ name: "right", subAgents: [remote("remote_helper", cb)] })] }));
}

// Streams that follow ADK's own aggregation through a restart, a Task and two artifacts; their helpers are scoped to this block.
{
  const T = "task-1", C = "ctx-1";
  const task = { kind: "task", id: T, contextId: C, status: { state: "working" } };
  const chunk = (art, parts, append, lastChunk, metadata) => ({ kind: "artifact-update", taskId: T, contextId: C, artifact: { artifactId: art, parts: typeof parts === "string" ? text(parts) : parts, ...(metadata ? { metadata } : {}) }, append, lastChunk });
  let mid = 0; const message = (role, t) => ({ kind: "message", messageId: `msg-${++mid}`, role, parts: text(t), taskId: T, contextId: C });
  const midTask = (arts, status) => ({ kind: "task", id: T, contextId: C, status: { state: "working", ...(status ? { message: { kind: "message", messageId: `st-${++mid}`, role: "agent", parts: text(status) } } : {}) }, artifacts: arts.map(([id, t]) => ({ artifactId: id, parts: text(t) })) });
  const status = (t) => ({ kind: "status-update", taskId: T, contextId: C, final: false, status: { state: "working", message: { kind: "message", messageId: `s-${++mid}`, role: "agent", parts: text(t) } } });
  const final = { kind: "status-update", taskId: T, contextId: C, final: true, status: { state: "completed", message: { kind: "message", messageId: "fin", role: "agent", parts: text("Done.") } } };
  const finalBare = { kind: "status-update", taskId: T, contextId: C, final: true, status: { state: "completed" } };
  const H = chunk("art-1", "Hel", false, false);
  const aggregationStreams = {
    "restart-after-message": [task, H, message("agent", "Hel"), chunk("art-1", "Bye", false, false), chunk("art-1", "XX", true, false, { adk_partial: true }), chunk("art-1", "!", true, true), final],
    "task-clears-aggregation": [task, H, midTask([["art-1", "Hel"]]), chunk("art-1", "lo", true, false), chunk("art-1", "XX", true, false, { adk_partial: true }), chunk("art-1", "!", true, true), final],
    "two-artifacts-same-text": [task, H, chunk("art-2", "He", false, false), chunk("art-2", "l", true, true), chunk("art-1", "lo", true, true), final],
  };
  for (const [name, chunks] of Object.entries(aggregationStreams)) await run(name, remote("remote_helper", chunks));
}

// Restatement, status and metadata streams beside ADK's aggregation; their helpers are scoped to this block.
{
  const T = "task-1", C = "ctx-1";
  const task = { kind: "task", id: T, contextId: C, status: { state: "working" } };
  const chunk = (art, parts, append, lastChunk, metadata) => ({ kind: "artifact-update", taskId: T, contextId: C, artifact: { artifactId: art, parts: typeof parts === "string" ? text(parts) : parts, ...(metadata ? { metadata } : {}) }, append, lastChunk });
  let mid = 0; const message = (role, t) => ({ kind: "message", messageId: `msg-${++mid}`, role, parts: text(t), taskId: T, contextId: C });
  const midTask = (arts, status) => ({ kind: "task", id: T, contextId: C, status: { state: "working", ...(status ? { message: { kind: "message", messageId: `st-${++mid}`, role: "agent", parts: text(status) } } : {}) }, artifacts: arts.map(([id, t]) => ({ artifactId: id, parts: text(t) })) });
  const status = (t) => ({ kind: "status-update", taskId: T, contextId: C, final: false, status: { state: "working", message: { kind: "message", messageId: `s-${++mid}`, role: "agent", parts: text(t) } } });
  const final = { kind: "status-update", taskId: T, contextId: C, final: true, status: { state: "completed", message: { kind: "message", messageId: "fin", role: "agent", parts: text("Done.") } } };
  const finalBare = { kind: "status-update", taskId: T, contextId: C, final: true, status: { state: "completed" } };
  const H = chunk("art-1", "Hel", false, false);
  const fileChunk = (art, t, append, last) => chunk(art, [{ kind: "text", text: t }, { kind: "file", file: { uri: "https://example.com/a.png", mimeType: "image/png" } }], append, last);
  const statusStreams = {
    "task-status-then-message": [task, midTask([["art-1", "Hel"]]), status("Thinking"), message("agent", "Thinking"), final],
    "two-artifact-tasks": [task, H, midTask([["art-1", "Hel"]]), chunk("art-2", "Sky", false, false), midTask([["art-1", "Hel"], ["art-2", "Sky"]]), final],
    "two-artifact-message-replace": [task, H, chunk("art-2", "Sky", false, false), message("agent", "HelSky"), chunk("art-1", "Bye", false, false), message("agent", "Bye"), finalBare],
    "custom-metadata-chunk": [task, { ...chunk("art-1", "Hel", false, false), metadata: { adk_custom_metadata: { note: "x" } } }, message("agent", "Hel"), final],
    "task-status-final-twice": [task, midTask([["art-1", "Hel"]], "Thinking"), final, midTask([["art-1", "Bye"]], "Thinking"), { ...final, status: { state: "completed", message: { kind: "message", messageId: "fin2", role: "agent", parts: text("End.") } } }],
    "task-append-replace-last": [task, midTask([["art-1", "Hel"]]), chunk("art-1", "Q", true, false), chunk("art-1", "Hel", false, true), final],
    "file-part-append-marked": [task, H, midTask([["art-1", "Hel"]]), fileChunk("art-1", "A", true, false), chunk("art-1", "XX", true, false, { adk_partial: true }), final],
    "status-between-final": [task, chunk("art-1", "The answer is 42.", false, false), status("Finalizing"), chunk("art-1", " Done.", true, false), final],
    "status-last-other-replace": [task, H, status("T"), chunk("art-1", "lo", true, true), chunk("art-2", "lo", false, true), final],
    "status-task-grown": [task, H, status("Thinking"), chunk("art-1", "lo", true, false), midTask([["art-1", "Hello"]], "Thinking"), final],
    "status-two-tasks": [task, H, status("Thinking"), midTask([["art-1", "Hello"]]), midTask([["art-1", "Hello"]]), final],
  };
  for (const [name, chunks] of Object.entries(statusStreams)) await run(name, remote("remote_helper", chunks));
}

// Streams with a second task id, a thought part, citation and prefixed custom metadata, a file part before an append, and two peers with equal ids; their helpers are scoped to this block.
{
  const T = "task-1", C = "ctx-1";
  const task = { kind: "task", id: T, contextId: C, status: { state: "working" } };
  const chunkOf = (tid, art, parts, append, lastChunk) => ({ kind: "artifact-update", taskId: tid, contextId: C, artifact: { artifactId: art, parts: typeof parts === "string" ? text(parts) : parts }, append, lastChunk });
  const chunk = (art, parts, append, lastChunk) => chunkOf(T, art, parts, append, lastChunk);
  let mid = 0; const message = (role, t, tid = T) => ({ kind: "message", messageId: `msg-${++mid}`, role, parts: text(t), taskId: tid, contextId: C });
  const finalOf = (t, id = "fin") => ({ kind: "status-update", taskId: T, contextId: C, final: true, status: { state: "completed", message: { kind: "message", messageId: id, role: "agent", parts: text(t) } } });
  const final = finalOf("Done.");
  const finalBare = { kind: "status-update", taskId: T, contextId: C, final: true, status: { state: "completed" } };
  const withFile = (t) => [{ kind: "text", text: t }, { kind: "file", file: { uri: "https://example.com/a.png", mimeType: "image/png" } }];
  const H = chunk("art-1", "Hel", false, false);
  const restating = (t, metadata) => ({ kind: "task", id: T, contextId: C, status: { state: "working" }, artifacts: [{ artifactId: "art-1", parts: text(t) }], ...(metadata ? { metadata } : {}) });
  const taskIdStreams = {
    "custom-metadata-relay-prefix": [task, { ...H, metadata: { adk_custom_metadata: { "a2a:note": "x" } } }, message("agent", "Hel"), final],
    "citation-chunk": [task, { ...H, metadata: { adk_citation_metadata: { citations: [{ startIndex: 0, endIndex: 3, uri: "https://example.com/cite" }] } } }, message("agent", "Hel"), final],
    "thought-chunk": [task, chunk("art-1", [{ kind: "text", text: "hm", metadata: { adk_thought: true } }, { kind: "text", text: "Hel" }], false, false), message("agent", "Hel"), final],
    "file-last-then-append": [task, chunk("art-1", withFile("Hel"), true, true), chunk("art-1", "X", true, false), message("agent", "X"), final],
    "file-final-then-append": [task, chunk("art-1", withFile("Hel"), false, false), finalOf("Mid.", "mid"), chunk("art-1", "X", true, false), message("agent", "X"), final],
    "two-tasks-one-artifact": [task, chunkOf("task-1", "art-1", "Hello", false, false), chunkOf("task-2", "art-1", "Hel", false, false), chunkOf("task-2", "art-1", "lo", true, true), message("agent", "Hello", "task-2"), final],
    "replace-last-after-message": [task, H, message("agent", "Hel"), chunk("art-1", "Hel", false, true), final],
    "marked-task": [task, H, restating("Hel", { adk_partial: true }), chunk("art-1", "lo", true, false), message("agent", "Hello"), final],
    "replace-last-message-append-last": [task, chunk("art-1", "Hel", false, true), message("agent", "Hel"), chunk("art-1", "Hel", true, true), final],
    "two-tasks-equal-text": [task, chunkOf("task-1", "art-1", "Hel", false, false), chunkOf("task-2", "art-1", "Bye", false, true), chunkOf("task-1", "art-1", "Hel", true, false), message("agent", "Hel"), final],
    "replace-then-message": [task, H, chunk("art-1", "Bye", false, false), message("agent", "Bye"), final],
    "task-then-append-message": [task, H, restating("Hel"), chunk("art-1", "lo", true, false), message("agent", "lo"), final],
    "two-tasks-append-last": [task, chunkOf("task-2", "art-1", "Hel", false, false), chunkOf("task-1", "art-1", "Hello", true, true), final],
  };
  const equalIdStreams = {
    "two-agents-same-ids": [[task, H, finalBare], [task, chunk("art-1", "Hel", true, true), message("agent", "Hel"), final]],
  };
  for (const [name, chunks] of Object.entries(taskIdStreams)) await run(name, remote("remote_helper", chunks));
  for (const [name, [ca, cb]] of Object.entries(equalIdStreams)) await run(name, new adk.SequentialAgent({ name: "seq", subAgents: [remote("remote_a", ca), remote("remote_b", cb)] }));
}
