<p align="center">
  <img src="https://silverprotocol.io/hero.png" width="200" alt="A glass prism splitting a beam of white light into a rainbow" />
</p>

<h1 align="center">@silverprotocol/core</h1>

<p align="center">
  <b>AgJSON</b> — the open, typed transport for normalized agent-framework I/O, unopinionated about storage and rendering.<br/>
  The core package: the typed schema, the <code>Normalizer</code> contract, and the normative <code>reduce()</code>.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@silverprotocol/core"><img src="https://img.shields.io/npm/v/%40silverprotocol%2Fcore?color=0a7"></a>
  <a href="https://github.com/silverprotocol/AgJSON/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue"></a>
  <a href="https://silverprotocol.io/AgJSON"><img src="https://img.shields.io/badge/spec-1.0.0--rc.11-6ee7ff"></a>
</p>

---

Every agent framework — Claude Agent SDK, OpenAI Agents SDK, Google ADK, LangGraph,
Vercel AI SDK — streams its own shape of events. Build a client, a UI, or a tool
that works across more than one and you end up writing a bespoke adapter per
framework.

**AgJSON is the wire format that ends that.** It normalizes any framework's native
event stream into one typed, versioned, forward-compatible shape — so a client
written once works with every framework a normalizer exists for.

## What's in `core`

- **The schema** — `AgInput`, `AgEvent`, `AgMessage`, `AgReduceResult`, all as
  discriminated unions (typed, never `any`) with Zod validators.
- **The `Normalizer` contract** — the stateful, per-invoke
  `push(native): AgEvent[]` / `flush(): AgEvent[]` interface every
  `@silverprotocol/<framework>` package implements.
- **`reduce()`** — the normative fold from an `AgEvent` stream into the
  messages / turns / artifacts object graph your client renders.

## Install

```sh
npm install @silverprotocol/core
```

To actually **produce** AgJSON from a framework, add its normalizer:

```sh
npm install @silverprotocol/claude-agent-sdk
# or @silverprotocol/openai-agents / @silverprotocol/google-adk
```

## Consume AgJSON

`core` is the consumer side — validate an incoming event stream and fold it into
the object graph, with the same code regardless of which framework produced it:

```ts
import { ingestAgEvents, Reducer, AGJSON_VERSION } from "@silverprotocol/core";

const events = ingestAgEvents(rawWireObjects, {
  onReject: ({ input, reason }) => console.warn("not an AgJSON event:", reason, input),
});

const reducer = new Reducer();
for (const ev of events) reducer.push(ev);

const { messages, turns, artifacts, memory } = reducer.result();
const { liveAsks } = reducer; // questions that a run asks while it goes on: draw them too
console.log(AGJSON_VERSION, messages, liveAsks);
```

`ingestAgEvents` validates a list of raw wire objects against `AgEvent` and never throws, whatever an entry holds
(the consumer posture). Unknown fields pass through at every depth, less an own
`__proto__` member, which it drops (SPEC §13.7). An event it
cannot validate (a newer event type, an unknown enum value, a malformed known
type) is not folded: it rides in place as `{type: "ext.agjson.ignored", seq,
ignoredType, raw}`, which keeps its `seq` slot so the `Reducer` never mistakes it
for a gap. `raw` is for live inspection only; don't persist it. Input that is not
an event at all (not an object, no string `type`, no number `seq`) returns
nothing and goes to the optional `onReject` callback. `Reducer` folds the
validated stream into the normative snapshot; `AGJSON_VERSION` is the wire
version this build implements (`1.0.0-rc.11`).

### What waits for a person or for the client

**Three places tell your client what waits. Draw all three:**

| What waits | Where it is |
|---|---|
| A question on which the run has paused | `asks` in the `outcome` of a turn that ended as `paused` |
| A question that the run asks while it goes on (`duringRun: true`) | `reducer.liveAsks` |
| A call that your client has to run itself | `openCalls(reducer.result())` |

- **`liveAsks` isn't in `result()`,** because such a question is no part of the stored conversation. A client that draws
  only the result doesn't show it, and the agent waits.
- **A question leaves `liveAsks`** when its call has a final result, when its turn ends, or when your server's
  `input.update` no longer names it. If the turn ends as paused and names it, it stands in that turn's `asks` from the same
  event on, so it's never in both places. An answer alone doesn't take it out: remember on the client what the person has
  answered.
- **After a reload** a client can't know what an open question asked before it joined: a snapshot doesn't hold it. Keep
  the question on your server for as long as it's open, and give it to the client beside the snapshot.
- **`openCalls` goes by the call's id:** a call is open until a finished result for its id stands in a later turn. If a
  conversation holds two calls with one id, it can't tell them apart.
- **It says what the conversation holds.** Your server can have ended a call without a word in the stream. It then
  answers a result for it with `not-open`.

`liveAsks` and `openCalls` are beta.

### Before a client opens an address

**Check every address before your client opens it or makes a link of it.** The model, a tool or a web page can have
written it, and our packages pass it on as it is. An address that begins with `javascript:`, for example, can run code
in your page.

```ts
/** The address, if a client may open it; otherwise undefined. */
export function openable(address: string): string | undefined {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined; // no whole address, such as "/login"
  }
  if (url.username !== "" || url.password !== "") return undefined; // https://bank.example@evil.test/ leads to evil.test
  return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
}
```

Let `URL` read it, as here. Comparing the first letters isn't enough: a browser also accepts ` JavaScript:`, with a
space and capitals. If your app has addresses of its own kind, allow each by name. Show an address that doesn't pass
as text, and not as a link.

**That an address passes doesn't say that it is the right one.** Show its host (`new URL(address).host`) where a person
decides to follow it, above all for a sign-in.

It holds wherever an address stands, for example:

- **a source or a citation:** `url` of `source.source`, and of the entries in a text's `citations`
- **a link that a tool gives:** `uri` of a `resource-link` block, `url` of a `search-result` block
- **a sign-in or another page that a person is sent to:** `url` of a question, and the address in its `authConfig` or `metadata`
- **a link in the text** that the model wrote, or in anything that you show from `_meta` or an `ext` event

**On your server,** never fetch such an address inside your own network, and follow no redirect into it.

### When a client has lost events

`reducer.needsResync` is `true` when an event is missing or could not be applied, and
`reducer.resync` says what the client has to ask your server for:

- **`messages`:** the reader stands still and ignores every event until it gets a
  `messages.snapshot`.
- **`state`:** the messages go on, but the shared state isn't current. No change to it is
  applied until a `state.snapshot` comes. `result().state` still gives the last one the reader
  had, so check `resync.state` before you show it as current.

After a gap a reader that holds shared state waits for both. **Send two snapshots, one directly
after the other: the messages first, then the shared state.** In the other order the state can
stay marked as not current. Without shared state the messages are enough.

**If a `state.snapshot` came and `resync.state` is still `true`,** this version of the client
can't read it. Asking again brings the same.

**A server that passes events on sends each one as it received it,** not as `ingestAgEvent` gave
it. What stands in for a snapshot that couldn't be read doesn't say so after it was sent, and a
client that gets it would wait for nothing. If you have to send that one on, send
`unreadSnapshot(event)` with it, and give the client's `reducer.push(event, undefined, unread)`
its answer.

**A client can lack something without waiting.** A block that its version doesn't know is left
out of a snapshot or a tool result, and the rest is folded. `needsResync` doesn't say so;
`reducer.omissions` lists the places. Don't store such a fold in place of what you received,
and don't send it on as a snapshot: a server reads its own events with the newest version.

**Send them on every reconnect, too.** When the last events of a run are lost, nothing shows
the gap, not even the next run, which counts from 0 again. So the client doesn't ask.

```ts
import { type AgEvent, Reducer } from "@silverprotocol/core";

// A client keeps what a snapshot doesn't name, so name all of it: after you clear or shorten a conversation, too.
const none = { turns: [], artifacts: [], memory: [], inputs: [], lateResults: [] };

/** One conversation. Make it before its first run, and keep it for all runs and clients. */
function createConversation() {
  const fold = new Reducer();
  const open = new Map<string, string | undefined>(); // unfinished message or tool result → its turn
  const clients = new Set<(event: AgEvent) => void>();

  return {
    /** Every event of every run, in order. */
    live(event: AgEvent) {
      fold.push(event);
      const e = event as { type: string; seq: number; id?: string; turnId?: string; toolCallId?: string; more?: boolean };
      if (e.seq === 0) open.clear(); // a new run
      if (e.type === "message.start") open.set(`message ${e.id}`, e.turnId);
      if (e.type === "message.end" || e.type === "message.remove") open.delete(`message ${e.id}`);
      if (e.type === "tool.done" && e.more) open.set(`result ${e.toolCallId}`, e.turnId);
      if (e.type === "tool.done" && !e.more) open.delete(`result ${e.toolCallId}`);
      const turnIsOver = ["turn.done", "turn.error", "turn.abort"].includes(e.type) || (e.type === "message.remove" && e.id === "*");
      if (turnIsOver) for (const [what, turnId] of open) if (!e.turnId || turnId === e.turnId) open.delete(what);
      for (const client of clients) client(event);
    },

    /** Call it for a client that is new, and again for one that comes back. */
    connect(send: (event: AgEvent) => void) {
      let next = 0; // each client has numbers of its own, from 0 in each run
      let waits = true; // for its snapshots; until then it gets nothing
      let reloads = 0; // sent in this run

      function sendSnapshots() {
        if (!waits || open.size > 0) return; // in the middle of a message: wait for its end
        waits = false;
        const { state = {}, ...rest } = fold.result();
        send({ type: "messages.snapshot", seq: next++, ...none, ...rest });
        send({ type: "state.snapshot", seq: next++, snapshot: state });
      }
      function client(event: AgEvent) {
        if (event.seq === 0) next = reloads = 0;
        if (waits) sendSnapshots(); // they hold this event already
        else send({ ...event, seq: next++ });
      }

      clients.add(client);
      sendSnapshots();
      return {
        /** The client asked for a reload. `false`: another one would not help it. */
        reload() {
          if (!waits && ++reloads > 5) return false;
          waits = true;
          sendSnapshots();
          return true;
        },
        close() { clients.delete(client); },
      };
    },
  };
}
```

- **Wait until no message is open.** After a snapshot in the middle of a text, the rest of
  that text has no place in the record. It is lost, and nothing says so. A client that joins
  then sees nothing until the message has ended.
- **Give each snapshot the next number of the client's stream,** or 0. One at a number that was
  there before is ignored, and that of a lost event would hide the gap.
- **A snapshot can be lost, too.** The client asks again when the first thing on a new
  connection is not a `messages.snapshot`, when a `state.snapshot` comes without one directly
  before it, and when `needsResync` is still `true` after a few seconds.
- **A client whose version of this package has no `omittedFrom`** ignores a whole snapshot that
  holds one block its version doesn't know, and stays stopped, however often it asks. So `reload()`
  gives up after five in one run. Tell the client then, so that it can say that the app needs
  an update. A later client leaves such a block out and goes on; `omittedFrom(event)` says
  what is missing.
- **When you clear or shorten a conversation,** build its record anew and send both snapshots,
  with the empty lists and an empty state as above. Without them a client keeps what you have
  deleted.
- **Memory:** a snapshot replaces only records of scope `thread`. Send a record of another
  scope again as a `memory.write`.
- **A `display.required` that comes before its turn starts** is in no snapshot until then.
  Reload once more after that turn.

### For a program in another language

Two files in this package say as data what the code does:

- `@silverprotocol/core/agjson.schema.json`: every type by name, as a JSON Schema
  (draft 2020-12). It is as strict as a producer has to be, but for one rule that a JSON
  Schema can't say: no two answers of an input have the same `askId`.
- `@silverprotocol/core/vectors.json`: cases for a client or a server. Events with the
  result of the fold, inputs with the verdict of `checkAgInput`, stored messages with
  what remains of them, and values that fit a type or don't.

### How an input stands

What became of an input is something only your server knows, so your server tells the
clients, with `input.update`. No framework package sends it.

```ts
import type { AgEvent, AgInputStanding } from "@silverprotocol/core";

// `seq`: one more than the last event of `flush()`, or 0 where you send the report as a run of its own.
function inputUpdate(threadId: string, seq: number, report: AgInputStanding): AgEvent {
  return { type: "input.update", seq, threadId, inputs: [report] };
}

// After the last event of `flush()`: the run paused and waits for an answer.
const paused = inputUpdate("chat-1", 8, {
  inputId: "in-1", // the client's own id for what it sent
  reportNumber: 1, // counts up with every report on this input
  turnIds: ["t-1"], // every turn of it so far, the earlier ones too
  running: [], // nothing runs for it
  asks: [{ askId: "ask-1" }], // the questions that are open now
});
```

- **When:** after a run has ended or paused; when you accept an answer, before the first
  event of the run that it starts, and if another run of the thread is being sent just
  then, after its last event; and when you stop or lose a run, or work ends that went on
  after its turn.
- **An empty list says that there is none. A list you leave out says that you don't know.**
  Without `running` and `asks`, a client never learns that the input has ended.
- **Each report replaces the one before.** Read what it says from your record and count
  `reportNumber` up there in one step, so that the newer report has the greater number,
  with several servers too.
- **Never between two events of a run.** Name a question only after the client has got it,
  and drop it as soon as you accept its answer. The answer is an input too: report on both.

A client reads it from the fold: `inputStanding(result, inputId)` gives `working`,
`waiting`, `unknown` or `ended`, with the turns of the input. Only `ended` says that
an input has ended: a closed stream, or a list that nobody reported, does not.

Your server can send the event itself. While a normalizer writes the stream, push the report into it instead, so that
it gets its place and its number: `{ type: "__host_input_report__", inputs }`, after a run's turn has ended. While a run's
turn is open, the report is refused: an `ext.<vendor>.unparsed` event says so, nothing is kept, and you push it again later.

#### If you end a pause and drop an answer

A paused run can wait for several answers, and you keep those that came first. If you end such a pause before the last one
is there, for example because you let the run ask again, each answer that you had accepted no longer counts, and nothing that
it approves may run. Its input still has to get an end: write one turn for it, once. Core has no function for that, so write
it by hand:

```ts
import type { AgEvent, AgInputStanding } from "@silverprotocol/core";

// `turnId`: one that no run of this conversation has used, kept in your record, so that it's the same if you write it again.
// `seq`: from 0 in a run of its own. After the last event of a run, go on from that event's number.
function turnNotApplied(threadId: string, turnId: string, report: AgInputStanding): AgEvent[] {
  const { inputId } = report; // the input that brought the answer
  return [
    { type: "turn.start", seq: 0, threadId, turnId, inputIds: [inputId] },
    {
      type: "turn.error",
      seq: 1,
      turnId,
      message: "The question was taken back, so your answer no longer counts.", // your own words
      code: "input_not_applied", // you never handed it to the framework
    },
    // Only if your server sends `input.update` at all.
    { type: "input.update", seq: 2, threadId, inputs: [{ ...report, turnIds: [turnId], running: [], asks: [] }] },
  ];
}
```

Store the turn like any other. Send it in a run of its own, or after the last event of a run. Mark the input as begun in your
record, and hand over nothing of it later.

- **If you had accepted no answer for that pause, you owe no such turn.** That is the common case.
- **If a stop took the input itself back, you owe none either.** It is in the stop's receipt.
- **If your record can't show that you never handed the answer to the framework,** the code is `input_end_unknown`. An answer
  whose hand-over already ran to its end owes no such turn.

`tool.late.result` says how work ended that a call had started and that went on after
the call's own result. It stands in `result.lateResults`, not in the messages.

### Stored records and inputs

Messages and memory records you read back from storage, and inputs a client
sends, follow the same forward-compatible posture (AgJSON draft.4 §0.2):

```ts
import { readStoredAgMessages, readStoredAgMemoryRecords, checkAgInput } from "@silverprotocol/core";

const { value: messages, reports } = readStoredAgMessages(rowsFromYourStore);
for (const r of reports) console.warn("unreadable", r.path, r.ignoredType, r.raw);

const checked = checkAgInput(requestBody);
if (!checked.ok) return reply(400, { code: checked.code, path: checked.path }); // "unknown-value" | "malformed" | "major-mismatch" | "not-implemented"
```

- `readStoredAgMessage(s)` and `readStoredAgMemoryRecords` omit what they
  cannot read and report it: a `content` element that fails at any depth is
  omitted whole, and a record that fails is omitted from its array. Each report
  carries its `path`, the element's `type` when it has one, and the verbatim
  value, so inserting every report back at its place, in the order given,
  rebuilds the stored record. A tool result that holds an unreadable block
  loses only that block. Unknown fields pass through at every depth, less an own `__proto__`
  member; nothing is coerced. What
  they return is a view: keep storing and forwarding the record as received,
  never the view. `ingestAgEvent` reads the messages, memory and artifacts of a
  `messages.snapshot` and the content of a `tool.done` in the same way, and
  `omittedFrom(event)` gives the reports. A snapshot with messages of which none
  can be read is ignored whole, and so is any other event that fails.
- **An id of a provider or a framework is sent as it is.** Your server must never
  fetch, cancel or delete by an id that a client sent without checking that the id
  belongs to that client's conversation.
- Nothing in a stored message says which package wrote it. Each framework
  package exports `PACKAGE`, its `{ name, version }`, and so does core, for
  messages your app writes itself. Store that beside each message: the function
  below asks for it.
- `checkAgInput` rejects the whole input, before you act on any of it, when it
  fails the schema in any way other than an unknown field, and names one path
  and one class. `unknown-value`: a string outside a closed set this version
  defines (a `kind`, an answer `status`, a reasoning `effort`, a block `type` in
  `messages`, `run.system`, `run.context` or `results[].content`, …).
  `major-mismatch`: another major `version`. `malformed`: everything else,
  including a missing value, a wrong JSON type, a non-object input, or a
  `protocol` other than `"agjson"`. It judges `protocol` first, then `version`,
  then the rest; it checks the envelope members whatever the `kind`, and when
  the rest has both kinds of problem the class is `malformed`. An accepted
  input comes back with its unknown fields intact, less an own `__proto__`
  member.
- **Set a limit for the size of a request on your server,** before you read it as JSON. Neither `checkAgInput` nor the
  framework packages limit how much a message may hold: a text of 20 MB goes to the framework whole.
- **Check that the sender may do what the input asks.** For a `stop` a framework package only tells you what to call. It
  doesn't know whose run it is, so your server checks first that this sender may stop it. The same goes for an answer, a
  result and a message in somebody's conversation.
- **What a sender requires.** `require` in an input names what you must apply for it
  to be accepted at all, such as `"answers"`. Say what you apply:
  `checkAgInput(requestBody, { implements: ["messages", "answers"] })`. Anything else
  in the list rejects the input with `not-implemented`, and `entries` names it. If
  you say nothing, every input with a `require` is rejected.
- **Clients of an earlier version.** `resume` and `tool-result` are no kinds of an
  input any more; `send` carries answers, results and new messages. Until your
  clients are updated, take their inputs too:
  `checkAgInput(requestBody, { serves: ["1.0.0-rc.9"] })`. Such an input is judged by
  its own version's rules and comes back with `revision`. It has no `inputId`, so give
  it one. The names that work are the keys of `EARLIER_INPUTS`.
- `validateHitlAnswer` rejects an answer whose `status` is not a defined one
  (`unknown-status`), so an unrecognized status is never read as a grant.

**For a client on an older schema,** `readStoredAgMessagesFor` leaves out what that schema does not
know and tells you what. Such a client has to tell you its revision when it loads a chat; an input
states it in `version`.

```ts
import { PACKAGE, readStoredAgMessagesFor, type AgStoredMessage } from "@silverprotocol/core";

const records: AgStoredMessage[] = [
  { message: { id: "m1", role: "assistant", content: [{ type: "text", text: "Hello" }] }, writer: PACKAGE },
  { message: { id: "m2", role: "user", content: [] }, writer: "not-known" }, // nobody noted it
];
const { value, reports, writerNotKnown } = readStoredAgMessagesFor(records, { target: "1.0.0-draft.8" });
```

- `target` is one of `STORED_TARGET_REVISIONS`. A missing or unlisted one is refused.
- `writer` is the `PACKAGE` that stored the message, or `"not-known"` on purpose; one stored before
  you noted it may name the version that your deployment records show. `isListedStoredWriter` checks
  it before you store it. A message without a listed one is refused with an `UnsupportedWriterError`.
- **Today it changes nothing** for any revision on its list, because their message schemas are the
  same. Messages passed as `"not-known"` may be left out once a rule needs the writer.
- It does not turn a message into what an older package version would have stored, and it does not
  remove secrets that one stored. Never store the result in place of the message.

Bound the size of untrusted input before it reaches the SDK. Then validate it
with core's entry points (`ingestAgEvent`, `ingestAgEvents`, `checkAgInput`,
`readStoredAgMessage`, `readStoredAgMessages` and `readStoredAgMemoryRecords`)
rather than a direct `parse` or `safeParse` on an exported schema. The entry
points stop validating a list or map at its first invalid entry, where a
direct parse is not guaranteed to. `ingestAgEvents` still checks each event it
is given, and the stored-record readers still check and report each entry they
omit, so bound the size first.

### Persisting a fold

A turn record's `displayRequired[]` carries grounding UI that the provider
requires a display to render (for example Google Search Suggestions), and the
provider's terms may not allow storing it. Persist `toPersistable(result)`, the
same fold with every turn record's `displayRequired` omitted and nothing else
changed, unless the grounding provider's terms permit storing
`displayRequired` (SPEC §13.3, "Grounding records and the host"). Those terms
can also limit how long a turn's `sources[]` and grounded content are kept and
who they are re-displayed to; `toPersistable` leaves them in the fold, so apply
the terms to them yourself.

```ts
import { toPersistable } from "@silverprotocol/core";

await store.save(toPersistable(reducer.result()));
```

Memory records follow the same rule. A `memory.write` of scope `agent`, `user`
or `skill` records a write to the producer's own cross-thread store, not a
promise that you keep it. `toPersistable` keeps scope `thread` memory and
omits every other record unless you declare the non-thread scopes you persist
(SPEC §8.0 host obligation 7), and each omission is reported to you by
`toPersistableWithReport`; `toPersistable` returns the projection alone:

```ts
import { toPersistableWithReport } from "@silverprotocol/core";

const { result, omitted } = toPersistableWithReport(reducer.result(), { memoryScopes: ["user"] });
for (const o of omitted) log.info("memory not persisted", o.scope, o.key);
await store.save(result);
```

If you emit `agent.capabilities`, declare the same list there as
`memoryScopes`.

A memory record carries the `_meta` of the write that set it. A `value` write
replaces the record whole, `_meta` included, and a `patch` replaces `_meta`
only when the write carries one. A member of the write that the record does
not declare is not carried.

`Reducer.push` folds each event less an own `__proto__` member at any depth
(SPEC §13.7), so no state, memory or block value in the result holds one. A host
that seeds a fold from its own store copies the stored value with `copyJson`,
which drops the member the same way and returns only ordinary objects.

`Reducer.push` keeps its own copy of each event, and `result()` and
`toPersistable` return a new copy on every call, so a host that mutates an event
after pushing it, or mutates a result, never changes the fold. Core makes these
copies itself and does not need a global `structuredClone`. One exception: a
Date, Map, Set, RegExp, Error, ArrayBuffer, typed array or boxed primitive that
a host places in an event it pushes is not copied. The fold, every `result()`
and `toPersistable` share that object with the host's event, so a host that
mutates it after `push()` sees the change in the fold. No AgJSON value holds
one: an event read from the wire or emitted by a normalizer never does.

## Produce AgJSON

Turn a framework's native stream into AgJSON with its normalizer — the output is
framework-neutral, ready to send over the wire, persist, or feed straight to the
`Reducer` above:

```ts
// `query` is the Claude Agent SDK's own streaming call — you keep using
// your framework as-is; the normalizer just translates what it emits.
import { query } from "@anthropic-ai/claude-agent-sdk";
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";

const n = createClaudeNormalizer();
const agEvents = [];
for await (const native of query({ prompt: "call the echo tool" }))
  agEvents.push(...n.push(native)); // one native event → 0+ AgEvents
agEvents.push(...n.flush());        // seal anything still open
```

### Put the input's id on the turn

If your server takes `AgInput`s from clients, each turn has to say which input it is for:
`inputIds` on `turn.start`. The packages don't know the id, so your server adds it, as
`forInput` does below. Without it, a client can't answer a question or send a tool's
result, because both have to name that input.

Before the loop:

```ts
import type { AgEvent } from "@silverprotocol/core";

// `input` is the AgInput that a client sent, and that this run is for. A `start` can come without an id: make one, and store it with the input.
const inputIds = [input.inputId ?? crypto.randomUUID()];
const forInput = (ev: AgEvent): AgEvent => (ev.type === "turn.start" ? Object.assign({}, ev, { inputIds: [...inputIds] }) : ev);
```

And on everything the normalizer gives, `flush()` too, before you store or send it:

```ts
agEvents.push(...n.push(native).map(forInput));
agEvents.push(...n.flush().map(forInput));
```

- **You gave the run another input while it was going on?** If you can tell which input a
  turn is for, give that turn that id alone. If you can't, give every turn that begins
  after it both ids: `inputIds.push(id)` does that.
- **A run that goes on after an answer** is for the input that brought the answer, so it
  has that input's id.
- **A turn that you send again** keeps the `inputIds` it began with.
- **No input, no `inputIds`:** for a run that no client's input started, as from a
  schedule, leave this out. The same goes for a turn that your server opens only to write
  its own result for a call it ended.
- **A question that was stored open before your server did this** can't be answered as it
  is: its turn has no `inputIds`. Give that turn one in your store, once: the `inputId` of
  the input that it was for, or a new id if you don't have it. Then send your clients the
  conversation again, as a `messages.snapshot` with its `turns`. A repeated `turn.start`
  doesn't bring the id. If an answer is then refused as `not-open`, ask the person again.

### For a client on an older schema

A server can be newer than its clients. Every normalizer takes the schema revision to
write as the option `target`, and each package exports the revisions it accepts as
`ACCEPTED_REVISIONS`. **Today every package accepts only its own revision, so an older
schema isn't served yet.**

- For the package's own schema, leave `target` out. Don't write a revision into your
  code: after an upgrade the package accepts its new one, and yours would be refused.
- A revision that is not on the list throws an `UnsupportedRevisionError` when the
  normalizer is created.
- **Look at the list before you ask for a revision.** A package from before this release
  ignores `target` without an error. An app that moves back to such a version would send
  the wrong schema, and nothing would say so. A server that picks the package's version
  itself does this check when it is deployed.

```ts
import * as openai from "@silverprotocol/openai-agents";

function canEmitFor(pkg: object, revision: string): boolean {
  // Absent in a package from before this release.
  const accepted = (pkg as { ACCEPTED_REVISIONS?: readonly string[] }).ACCEPTED_REVISIONS;
  return accepted?.includes(revision) ?? false;
}

function normalizerFor(revision: string) { // the client's
  if (!canEmitFor(openai, revision)) throw new Error("This server cannot write that schema.");
  return openai.createOpenaiNormalizer({ target: revision });
}
```

The name, the values and the error can still change before 1.0.0.

### The text of an error

An error's text can repeat what a request held. If you write a normalizer, or put the text of
an error into an event yourself, run it through `publicErrorText` first:

```ts
import { publicErrorText } from "@silverprotocol/core";

publicErrorText("Rate limit reached. Please try again in 2s."); // stays as it is
publicErrorText("denied: Authorization: Bearer abc123def456"); // "denied: Authorization: Bearer [removed]"
```

It removes **known shapes** only: the user and password of an address, the value of a header or
setting with a known name, also at the end of a longer one (`authorization`, `x-api-key`,
`OPENAI_API_KEY`, `password`, …), what follows `Bearer`
or `Basic`, tokens in a link, and keys in the form of a few large providers. A login without the
scheme in front, such as `name:password@host`, can stay. When Node itself
repeats a header or an address, `INVALID_REQUEST_TEXT` takes the place of the whole text.

For an error that you carry as an object, use `publicErrorObject`. It keeps `name`, `message`,
`code`, `type`, `param` and the request id, each run through `publicErrorText`, and a `status`
that is a number. Everything else stays behind, headers and bodies included. With
`{ message: false }` the message stays behind too. `toJsonValueSafe` treats every `Error` in a
value this way. `publicErrorCode` lets a code through only when it is a short name.

**An event nobody can read** is carried whole, so what its own names say is all there is to go
by. `publicNative` returns a copy in which an error is reduced to its codes and a fixed text,
a member named for a credential (`authorization`, `apiKey`, `password`, …) is gone, and every
other text went through `publicErrorText`. Under a name that is an ordinary word too, like
`token`, `secret` or `credentials`, only a long value without spaces and with a digit goes. A secret under any other name, in a form of its own,
stays in it. A signature, or another value that a provider needs back unchanged, stays as it is;
only one that is nothing but a key, of at most 300 characters, goes. A link keeps what signs it (`X-Amz-Signature`, `sig`), but loses a parameter named
`token`, also at the end of a longer name, because nothing here tells whether that one signs a
link or a user in. A mark that says where a list goes on, like `page_token` or `$skiptoken`,
stays. Such marks are known by name: a paging parameter with another name that ends in `token`
is removed. For a member,
only a list of names counts and not how its name ends, because it's data that a client may need;
the text of an error is only read. A value that is a `data:` address with a text in it is read
too, also in base64, in the usual forms. What goes beyond a million characters in one event is
left out, and a text in another form is passed on as it is, so don't put keys where a text can
repeat them. A link in content that a package does know, like a tool's result, is sent as it is.

A question can hold the address that a person is to open. `publicAsk` gives back a question whose `url` is a web address
without a user name or a password in it, or has none; the refused one is taken out of its texts, too. An address with a
login in it goes out in no member. For a question that your app reports, every package does this itself. `withoutLogins` takes
such addresses out of any other value, and leaves every other address as it is, also a sign-in link with an e-mail address in it.
For a member that holds one address and no text, use `addressWithoutLogin`, which is stricter.

`publicAsk` also takes known keys out of a question's words: its `message`, its `reason`, and what its choices and grant modes
say. `[removed]` stands there, so a person sees that something is missing. What an answer names or brings back stays as it is,
also the `value` of a choice, and so does the signature of a link to a stored file: the person may have to open it. Modes that you
give by the option `grantModes` are your own words, and nobody reads them.
For the words alone, use `publicAskText`. It can take too much: `mail it to https://a.example,me@b.example` reads like a
login, so put a blank after the comma. If a question holds the call that it is about, in a member of its `metadata`, give that
name to `publicAsk` as `{ stays: ["name"] }`: then it stays as it is on the call's own card.

`publicLink` reads the link of a source, a citation or a file like a text, and every package uses it there. What signs a link
stays, but for a signature that by chance holds the form of a key; that one is taken out. What says where a list goes on is read
the same way. The `AWSAccessKeyId` beside an older link's `Signature` stays, too: it says who signed, and is no secret. A value
under a name like `key`, `code`, `auth` or `access_token` reads `[removed]`, also where it was no secret: such a link may open
another page, or none.

**The name of a member is read, too,** since some data lists its files, servers or accounts by an address or a key. A known key or a
login in a name reads `[removed]`, and a name that is an address is read like one. Names that read alike get a number, `[removed] 2`, so no
value is lost. A name that only looks like a key can read `[removed]`, too. `publicNative` does this itself. If your package goes
through such data in its own way, use `publicNames` for the names of each object, with `{ failure: true }` for what a failed call
left, `publicFile` to tell the bytes of a file in base64 from a text, and `publicData` for a `data:` address in what failed.

What a form asks a person is read as well: `publicAskSchema` reads each `title` and `description` in a question's `schema` like the
question's words, and leaves the names of the fields and every value. `publicAskAddresses` reads the addresses in the setup of a
sign-in and in a question's `metadata`: a login, a known key and a value under a name like `api_key` go from one that stands alone. The
links that a person opens to sign in stay as they were made. `publicAsk` does both for a whole question.

What it can't know stays in the text:
- a key without a known form or name, or one cut into pieces: "unknown key 7f3a…";
- a value in an encoding it doesn't read, base64 for example, except after `Basic`;
- the messages of another runtime than Node (Bun, Deno, Workers);
- the few characters of a text that `JSON.parse` repeats when it fails.

**The words of a framework or a provider can stay on the server altogether.** `failureOf` gives
a fixed text for them, `REQUEST_FAILED` or `TOOL_FAILED`, and the code beside it. With `true` as
its last argument it gives the real text, run through `publicErrorText`. `checkCarryErrorText`
reads the option `carryErrorText` for it and refuses anything but `true`, `false` or nothing.
Log the real reason on your server.

```ts
import { failureOf } from "@silverprotocol/core";

const failure = { text: "Rate limit reached for org-abc", code: "rate_limit_exceeded" };
failureOf("request", failure, false); // { message: "The request failed. Details are not shown.", code: "rate_limit_exceeded" }
```

If a text must not reach your clients at all, replace it whole. Don't use it for what a tool or
a model wrote: that is content, and a word in it could be removed by mistake.

### The data of a failed tool

In what a failed tool, server or program gave back, a member can say by its name that its value is a secret, such as `password` or
`token`. Use `publicValues` and `publicNative` together there, in this order:

```ts
import { publicData, publicNative, publicValues, type JsonValue } from "@silverprotocol/core";

function byName(value: JsonValue, depth = 0): JsonValue {
  if (typeof value === "string") return /^\s*data:/i.test(value) ? publicData(value) : value; // a file in an address
  if (typeof value !== "object" || value === null) return value;
  if (depth === 500) return "[removed]"; // deeper than any real data: else a tool could make this throw
  if (Array.isArray(value)) return value.map((one) => byName(one, depth + 1));
  const valueOf = publicValues(value); // once for each object
  return Object.fromEntries(Object.entries(value).map(([name, one]) => [name, byName(valueOf(name, one), depth + 1)]));
}

declare const failed: JsonValue; // what the tool gave back
const shown = publicNative(byName(failed), { carryErrorText: true });
```

- `publicValues` decides by the name alone, by the same names as in the text of a failure, and gives `[removed]` for the value.
  `publicNative` decides for some names by the value as well, since a provider's ordinary data uses them for ordinary words, so by
  itself it isn't enough here. It reads everything else: the texts, the links and the names.
- It doesn't know what a value says. So `{ password: "Required" }`, the answer of a form, reads `[removed]` too, and so does an
  ordinary word under `token`. `pwd` stays: there it's the folder that a program works in.
- A list of texts under such a name goes like a text. A number goes only under the name of a password, but for 0 and 1. An object's
  own members are read by their names.
- It's only for what failed. In a result that worked, `token` is often an ordinary word.

### The view of a tool

A tool's server can declare a view for it, for example a weather card. Most frameworks don't
pass that on. Every framework package takes the option `toolView` for it, and a client finds the
answer in the call's `toolMetadata["agjson/view"]`:

```ts
const views: Record<string, string> = { get_weather: "ui://weather/card" };

const toolView = (toolName: string, serverName: string | undefined) => {
  const resourceUri = serverName === "weather" ? views[toolName] : undefined;
  return resourceUri === undefined ? undefined : { resourceUri };
};
```

This is your app's word, the tool's server hasn't declared it. **A client mounts what you
answer**, so a wrong entry shows a wrong view. If the framework names a view itself, that one
goes out. Some frameworks name it only with the result; then the call's start has your answer
and the result the framework's, and **the result's view is the one to mount.** What a result says
about its own view, in `_meta.ui`, is never changed.

The function is asked once for each call in a run, with the name of the tool and of its MCP
server where the framework names one. So it can answer from a list of tools that is still
growing. Give the same answer for a tool throughout a conversation, and answer at once: a
promise counts as no view. If the function fails or its answer is no address of 1 to 2,048
characters, the call goes out without a view, and `console.warn` names the tool. With the option
`onToolViewProblem` your app gets that report instead.

If you write a normalizer, wrap the finished one: `withToolViews(normalizer, options)`.

### "Once" or "always": the modes of an approval

An app can let a person choose how far a yes reaches. It takes three steps, and every framework package has the same
three. Leave all of them out unless **every** client of the stream says `hitl.grantModes: true` in its capabilities:
another client sends a yes without a mode, and that is refused.

**1. Name the modes**, with the option `grantModes` of the normalizer. They go out on the question, and again in the
paused turn's `asks`:

```ts
const grantModes = (toolName: string, serverName: string | undefined) =>
  serverName === "weather" && toolName === "get_weather"
    ? [
        { id: "once", label: "Allow once" },
        { id: "always", label: "Always allow the weather tool for me" },
      ]
    : undefined;
```

The label is all that the person goes by, so it has to say how far the yes reaches: this tool or all of them, these
arguments or any. No package can check that. Your function has to answer at once. If it fails, the question takes a plain
yes, and `console.warn` names the tool, or `onGrantModesProblem` if you give that.

**A question that says that not all details of its call can be shown takes a plain yes or a no.** It has no modes, with the
option and without it, also if your app reports it with modes of its own. So nobody makes a rule of what the card doesn't show. That holds for new questions. One that an earlier version has stored with modes stays as
it was stored, and a yes to it has to name one of them. To have it without them, end the pause with a stop, and let the question
come again as a new one. An answer that you had accepted for that pause then
[gets a turn of its own](#if-you-end-a-pause-and-drop-an-answer).

If your app reports a question itself, with `__host_ask__`, the stream may not have named its call yet. Then name the tool
beside the `ask`: `{ type: "__host_ask__", ask, toolName, serverName }`. No client sees the two names.

**2. Hand the stored question over with the answer.** Make the input converter with `grantModes: true`, and give
`answers()` the paused turn's `asks` as `host.asks`. **Take them from your store, never from the client:** a client that
sends its own list chooses its own modes. The answer is checked against what the person was offered, not against what your
function would say now. A yes without its stored question is refused with a `reason`, and nothing runs. A no always goes
through.

**3. Store your own rule** from the `granted` that `answers()` gives back, after the framework has taken the answers:

```ts
import type { AgGranted } from "@silverprotocol/core";

const rules = new Set<string>(); // yours, for each user

function remember(granted: readonly AgGranted[]): void {
  for (const { mode, toolName, serverName } of granted) {
    // Your own table of modes decides what an id means. An id that you don't know is no rule.
    if (mode.id === "always" && serverName !== undefined) rules.add(JSON.stringify([serverName, toolName]));
  }
}
```

A tool's name alone is not one tool: two servers can each have a `search`, and an "always" for one would reach both. **A
framework that names no server can't tell them apart.** There, give such tools different names, or offer no "always" for
them. The package keeps no rule and never uses a framework's own memory of a yes: your app asks its rules before the
next call.

If you write a normalizer, wrap the finished one: `withGrantModes(normalizer, options)`. If you write an input converter,
give `checkAnswerSet` its fourth argument when `usesGrantModes(setup)` says so, and return its `granted`.

## Very long runs

A run with no natural end, such as a voice session of many hours, does not make a package's memory grow without end:

- **What is closed is forgotten after a while.** A package remembers its newest 5,000 closed turns, and as many
  messages and ended text streams. What is still open is never forgotten, and the ids of tool calls stay until the run
  ends. A result that comes later than that for a message is left out, and an `error` event with the code `too_late`
  stands in its place. It names no call; it comes back from the `push()` that was given the result, so an app that
  needs the result finds it there. So the same late result can arrive in a short run and be left out in a very long one: that is
  meant so. Never use the id of an old turn for a new one: a client then asks for a snapshot.
- **A native event that can't be read** is taken back, and the run goes on. For that a package keeps the run's events,
  up to 5,000 of them or about 20 million characters. After that it keeps two spare copies of itself up to date instead,
  so each event costs about three times the work. The next 700 events, while the copies are filled, take a little
  longer still. Past that point the run survives two unreadable events; at the third the stream ends, with the `error`
  event and a `turn.abort` for each open turn. Connecting again to the same run brings nothing more then.

## API stability

Symbols tagged `@beta` in the type declarations are outside the 1.x promise:
they may change in a minor release. Two kinds are tagged:

- **In `core`, the producer helpers** for writing a normalizer:
  `StreamAssembler` and its types (`AssemblerCheckpoint`, `SeqlessEvent`, the
  `*Fields` types), `withAtomicPush` with its options and its error pair
  (`NORMALIZER_ERROR_MESSAGE`, `normalizerErrorCode`), the error-text helpers
  (`publicErrorText`, `publicErrorObject`, `publicErrorCode`,
  `publicNative`, `publicNames`, `publicValues`, `publicFile`, `publicData`, `isSealed`, `publicAsk`, `publicAskSchema`, `publicAskAddresses`, `withoutLogins`, `addressWithoutLogin`, `unreadNotice`, `unreadBlock`,
  `HOST_COMPLETE`, `HOST_CANCELLED`, `HOST_ERROR`, `HOST_ASK`, `HOST_ASK_END`, `HOST_TOOL_RESULT`, `HOST_INPUT_REPORT`, `HOST_DENIED`, `HOST_STARTED`,
  `readHostReport`, `checkAnswerSet`, `AgInputRefusedError`,
  `INVALID_REQUEST_TEXT`), the fixed texts of a failure (`REQUEST_FAILED`, `TOOL_FAILED`, `RESULT_UNKNOWN`,
  `failureOf`, `checkCarryErrorText`, `UnsupportedOptionError`), the names of the options that
  carry something and their check (`CARRY_OPTIONS`, `checkCarryOptions`), the views of tools
  (`withToolViews`, `TOOL_VIEW_KEY`, `ToolView`, `ToolViewOptions`,
  `ToolViewProblem`), the modes of an approval (`withGrantModes`, `usesGrantModes`, `GrantModeOptions`,
  `GrantModesProblem`, `AgGranted`), and the JSON-safety
  helpers with their issue types and markers (`toJsonValue*`, `isJsonValue`,
  `JsonSafeIssue*`, `JSON_SAFE_*`).
- **In the framework packages, an exported type or value that restates the
  upstream SDK's native shapes or values.** It follows the package's peer
  range. Each package's own API (its `createXNormalizer()`, the options it
  takes and its helpers) carries the 1.x promise.

## Learn more

- **Spec & docs** — [silverprotocol.io/AgJSON](https://silverprotocol.io/AgJSON)
- **Flagship, examples & discussion** — [github.com/silverprotocol/AgJSON](https://github.com/silverprotocol/AgJSON)
- **This SDK** — [github.com/silverprotocol/typescript-sdk](https://github.com/silverprotocol/typescript-sdk)

## License

MIT
