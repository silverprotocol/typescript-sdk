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
