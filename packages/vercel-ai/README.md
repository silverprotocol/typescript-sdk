# @silverprotocol/vercel-ai

AgJSON normalizer for the **Vercel AI SDK** —
[`ai`](https://github.com/vercel/ai) (`streamText` fullStream
`TextStreamPart` → `AgEvent[]`). It **sits on top of your `streamText`
call** and translates the stream parts it yields into framework-neutral
AgJSON; it doesn't replace the SDK you already use.

## Install

```sh
npm install @silverprotocol/vercel-ai ai
```

`@silverprotocol/core` is a required peer (pulled in automatically). `ai` is
the Vercel AI SDK itself — you need it to *produce* the stream parts. (The
normalizer guards `TextStreamPart`s structurally, so if you only feed it
already-captured parts it's just a type-level peer.)

It takes ai 6 from 6.0.260 on and ai 7 from 7.0.70 on. What was tested with which version is in
[the table at the end](#upstream-compatibility).

## Usage

```ts
import { streamText } from "ai";
import { openai } from "@ai-sdk/openai";
import type { AgEvent } from "@silverprotocol/core";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";

// Call streamText as usual — this package normalizes what it emits.
const result = streamText({
  model: openai("gpt-5.6"),
  tools: { echo: echoTool },
  prompt: "call the echo tool",
});

// `input` is the AgInput that a client sent, and that this run is for. A `start` can come without an id: make one, and store it with the input.
const inputIds = [input.inputId ?? crypto.randomUUID()];
const forInput = (ev: AgEvent): AgEvent => (ev.type === "turn.start" ? Object.assign({}, ev, { inputIds: [...inputIds] }) : ev);

const n = createVercelNormalizer();
const agEvents: AgEvent[] = [];
// fullStream is the typed TextStreamPart stream (on ai v7 it is aliased to
// `result.stream` — both names work across the supported range).
for await (const native of result.fullStream)
  agEvents.push(...n.push(native).map(forInput)); // one TextStreamPart → 0+ AgEvents
agEvents.push(...n.flush().map(forInput));        // seal anything still open
```

**Put the input's id on the turn,** as `forInput` does here: without it, a client can't answer a question or send a tool's result. See [Put the input's id on the turn](https://github.com/silverprotocol/typescript-sdk/tree/main/packages/core#put-the-inputs-id-on-the-turn) in core's README.

`push()` returns the `AgEvent[]` synthesized from each native
`TextStreamPart`; `flush()` drains buffered end-of-stream state. Any
async/sync iterable of `TextStreamPart`s works — a live `streamText` run, or
parts you captured earlier.

A usage number that isn't a real number (`NaN` or `Infinity`) is left out of the
events. The other counts still arrive.

Use one normalizer per `streamText` run. Turn and message ids must stay unique
across every run you fold into one reducer, and the fullStream carries no id
until the step finishes, so each normalizer draws a random id stem by default.
For deterministic ids (tests, replaying captured parts), pass
`createVercelNormalizer({ invokeId })`; keep the value unique per run within a
fold, or the reducer parks on the repeated turn.

Pass the host's own thread id as `createVercelNormalizer({ threadId })`. The
normalizer stamps it as the `threadId` of every turn and message it opens: the
partition root a key-value store writes each unit under (spec §1.2). The AI
SDK's fullStream has no thread concept, so with no `threadId` option the facet
stamps the fixed label `"vercel"` as a facet-local placeholder, not a partition
root; a host that persists by `threadId` supplies its own.

Say which model you use with `createVercelNormalizer({ modelId })`, and each message has it in
`model`, as with other frameworks. The AI SDK's stream names a model only at the end of a step,
where the provider says which one answered: that name is in `metadata.model` of the message. Leave
`modelId` out if a run can change its model.

Then fold the resulting `AgEvent`s into messages and turns with
`@silverprotocol/core`'s `reduce()` — the same client code regardless of which
framework produced the stream.

**Let your client check an address before it opens it:** see [Before a client opens an address](https://github.com/silverprotocol/typescript-sdk/tree/main/packages/core#before-a-client-opens-an-address).

### The SDK's agents

- **`ToolLoopAgent`:** its `stream()` gives the same result as `streamText`. Use it the same way.
- **`HarnessAgent`** (`@ai-sdk/harness`): **not covered.** We have never run this package with it.
- **`WorkflowAgent`** (`@ai-sdk/workflow`): **not supported.** It writes another stream, in
  which a step that ran twice comes twice. This package doesn't sort that out, so your clients
  could see the same answer or the same tool call twice.

### For a client on an older schema

`createVercelNormalizer({ target })` names the schema revision to write. **Today it accepts only this
package's own revision, so an older schema isn't served yet.**

- **Pass a value only if it is in the exported `ACCEPTED_REVISIONS`.** Any other value throws
  an `UnsupportedRevisionError`.
- **Don't write a revision into your code.** After an upgrade the package accepts its new
  revision, and yours would be refused. For the package's own schema, leave `target` out.
- **Check that the export exists.** A package from before this release ignores `target` without
  an error. [Core's README](https://github.com/silverprotocol/typescript-sdk/tree/main/packages/core#for-a-client-on-an-older-schema)
  has a function for both checks.
- The name, the values and the error can still change before 1.0.0.

### Providers

This package reads the AI SDK's own stream, so it doesn't depend on the provider.
Providers fill that stream differently, though. These are tested against live runs:
OpenAI (the Responses and Chat Completions APIs), Anthropic and Google Gemini, the
last two with thinking on. Others, such as Amazon Bedrock, Google Vertex AI, Mistral
or an OpenAI-compatible endpoint, go through the same code but are not tested.

### When a run waits for approval

A tool that needs a person's approval ends the `streamText` run. The normalizer
then emits one `hitl.ask` per waiting call and closes the turn as **paused**, not
as success:

<!-- not a program: the shape of two events -->
```ts
{ type: "hitl.ask", kind: "approval", askId, toolCallId, reason? }
{ type: "turn.done", outcome: { type: "paused", asks: [/* the same asks */] }, finishReason: "paused" }
```

**Read the pause from `outcome.type`,** not from `finishReason`: a reply that was
also cut short keeps `token_limit`, `refusal`, `safety_blocked` or `other` there. You can
answer its asks too. An older `ai` or provider package can report a failed or
cut-off reply as `other`, so with an ask open it closes paused as well.

**With Anthropic, `finishReason` can be `pause_turn`: the reply isn't finished, though nothing went
wrong.** Nobody is asked. Start a run with your stored messages as they are, so that the model can go on.
Newer versions of the SDK often go on by themselves while a tool of Anthropic's is still at work and
the run may take another step; then you never see it. A turn that waits for an answer or a result says
`paused` instead.

**For most apps, `createVercelInput()` prepares the answer:** see
[From a client's input to `streamText`](#from-a-clients-input-to-streamtext). It checks the set of
answers, takes changed arguments and results of a client's tools, and says what your clients have
to hear. What follows here is the same by hand, for an app that takes answers in a form of its own.

To answer, start a new run with your stored AI SDK messages and one tool message:

```ts
const asked = new Set(asks.map((ask) => ask.askId));
const replies = storedMessages.map((m) => (m.role === "assistant" && typeof m.content !== "string" ? m.content : []))
  .filter((reply) => reply.some((part) => part.type === "tool-approval-request" && asked.has(part.approvalId))); // those that asked
const unclear = replies.map((reply) => reply.flatMap((part) => (part.type === "tool-call" ? [part.toolCallId] : [])))
  .some((ids) => new Set(ids).size < ids.length || ids.includes("")); // an id twice, or an empty one
const found = new Set(replies.flat().map((part) => (part.type === "tool-approval-request" ? part.approvalId : undefined)));
const refuseAll = unclear || asks.some((ask) => !found.has(ask.askId)); // or a request that your messages don't have
const answers = { role: "tool" as const, content: asks.map((ask) => ({
  type: "tool-approval-response" as const, approvalId: ask.askId, approved: !refuseAll && decisions[ask.askId] === true,
  ...(ask.metadata?.["vercel/providerExecuted"] === true ? { providerExecuted: true } : {}), // or the provider never gets the answer
})) };
streamText({ model, tools, messages: [...storedMessages, answers] }); // a new normalizer for this run
```

- **A question can say "Not all details of this call can be shown. If you say yes, it runs with those
  too."** at the end of its `message`: live, on the paused turn, in `openAsks()`, and when it is asked
  again. Then the call has arguments that this package can't pass on to clients. So show the `message`
  with each question, and not only the call. Your server has all of them, in the SDK's own messages.
  Look at them there before you store the messages as JSON text, which can't hold every value.
- **With a tool that the provider runs, a question also says so if a number in its call may have been
  rounded:** a whole one beyond 2^53 - 1, or a fraction with more than 15 digits. The SDK has read the call by
  then, so its messages have the rounded number, too, and the provider goes by its own. Not every rounded
  number can be told. So let such a tool take long ids and exact amounts as text, not as numbers. If you
  can't change it, a middleware around the model (`wrapLanguageModel`) still gets the call's `input` as text.
- **Keep the AI SDK's own messages after every run,** also without an approval:
  `await result.responseMessages` with ai 7, `(await result.response).messages` with ai 6.
  With ai 7, the second one holds only the run's last step. Earlier tool calls and results
  are then missing, and the conversation breaks at a later message.
  The SDK looks the request up in them, and this package doesn't rebuild them from
  the AgJSON record.
- **Keep the reply that asked in your stored messages** until its requests are answered. It
  is not always the last one. If the example doesn't find every request in them, it answers
  all of them with no.
- **Store your answers, too:** first the tool message above, then the messages of the run that
  it started.
- **Answer every ask in one message.** If one is missing, the SDK runs the approved
  tools and then fails.
- **Take the decision on your server,** for the asks it stored. Set the
  SDK's `experimental_toolApprovalSecret` too, see
  [Answering an approval](#answering-an-approval).
  This package leaves the request's `signature` out of every event on purpose:
  whoever holds a signed request can approve that call. It is only in the SDK's
  messages. The signature proves that the request is yours, not that it is unanswered:
  the same signed request passes again. So check every answer against the asks that are
  still open in your store, and accept each one once.
- **The result lands in the new turn,** as a tool message with the same
  `toolCallId`. The earlier turn stays paused in the record.
- **A tool the provider runs** (a hosted MCP server) has
  `metadata["vercel/providerExecuted"]` on its ask. Its answer needs
  `providerExecuted: true`, as in the example: without it the SDK doesn't send the answer on, neither a
  yes nor a no, and the tool never runs. `createVercelInput()` sets it. Run nothing yourself. Its
  approved result comes back under a new `toolCallId`.

A request that became an ask has no `ext.vercel.frame`. One your `toolApproval`
policy (ai 7) answered by itself makes no ask and keeps its frame, without the
`signature`.

### When an MCP server asks a person during a call

The SDK gives such a question to your code and says nothing of it in the stream. So tell the
normalizer, and your clients get it like any other question:

```ts
import { createMCPClient, ElicitationRequestSchema, type ElicitResult, type MCPTransport } from "@ai-sdk/mcp";
import type { AgEvent } from "@silverprotocol/core";
import type { createVercelNormalizer } from "@silverprotocol/vercel-ai";

async function connect(
  transport: MCPTransport,
  normalizer: ReturnType<typeof createVercelNormalizer>, // the one of this run
  send: (events: AgEvent[]) => void, // to your clients
  answerFor: (askId: string) => Promise<ElicitResult>, // waits for the person's answer
) {
  const mcp = await createMCPClient({ transport, capabilities: { elicitation: {} } });
  mcp.onElicitationRequest(ElicitationRequestSchema, async ({ params }) => {
    const askId = crypto.randomUUID();
    const ask = { askId, kind: "form", message: params.message, schema: params.requestedSchema, duringRun: true };
    send(normalizer.push({ type: "__host_ask__", ask }));
    const answer = await answerFor(askId); // { action: "accept", content: { ... } }, or "decline" or "cancel"
    send(normalizer.push({ type: "__host_ask_end__", askId }));
    return answer;
  });
  return mcp; // `await mcp.tools()` are the tools for `streamText`
}
```

- **The words come from the server, not from your app, and the answer goes to that server.** It
  can ask for anything, a password too. Show people which server asks and where the answer goes,
  and check in your code that it comes from a person who may give it.
- **Look at what `push()` gives back for a question.** If it is an `ext.vercel.unparsed` with the
  name `__host_ask__`, nobody is asked, so don't wait for an answer. The `reason` is `malformed`
  for a question that couldn't be read. It is `unplaced` for an `askId` that was used, for a call
  that has its result, and after a run that failed or was stopped. With the name
  `__host_ask_end__` and `malformed`, your report of a question's end couldn't be read, so the
  question is still open.
- **For your other reports, look at the `error` events.** With the code
  `malformed_host_report` the report couldn't be read. With `too_late`, a call that has
  its result already got another one; the second is left out.
- **`duringRun: true` tells clients that the answer is taken while the run goes on.** Leave it out
  if your app takes the answer only after the run has paused. If such a question comes before the
  run's first part, the run goes on in the question's turn. A client finds such a question in
  [`reducer.liveAsks`](https://github.com/silverprotocol/typescript-sdk/tree/main/packages/core#consume-agjson),
  not in `reducer.result()`.
- **A question that sends the person to a page** (`kind: "url"`, with `url`) goes out with the
  address only if it begins with `https:` or `http:` and has no user name or password in it.
  Otherwise the question comes without it, and the address stands nowhere else in it.
- **A link that works once, such as one to sign in, belongs into the `url` of such a question.** It
  stays there as it was made, and everyone who reads the stream can open it. Don't put it into the
  words of a question, of its form or of a refusal: its code can read like a key, and then `[removed]`
  stands for it, and the link doesn't open. A question for an approval has no place for a link, so show it beside
  the question, from your own server.
- **In the form of a question that you report, an address with a user name and a password is cut in
  the values and in the names of its fields, too,** so don't use one there.
- **What your app puts into the `metadata` of a question goes to every client.** Only from its
  addresses is something taken out: a login, and where the address stands alone, known forms of keys
  and a value under a name such as `api_key` or `token`, too. So put nothing into it that a client
  must not have, and a link to sign in into the question's `url`.
- **Give each question an id of your own, as above.** A second question under an id that was
  used is not asked, not even the same one. The run itself goes on.
- **One that nobody has answered when the run ends well** is named by the turn's close, which is
  then `paused`. If the run fails or is stopped, the question is gone from the run's turn. If your
  app still waits for the answer then, show the question in a paused turn of your own, after
  `flush()`: `turn.start`, `hitl.ask` and `turn.done` with the question in `asks`, under a new
  `turnId`, with `seq` going on from the last event.
- **Report each question once,** also if it still waits when a later run begins. Pushed into that
  run's normalizer, it would stand in that run's turn, beside calls that it isn't about.
- **Say in the question what the person decides on.** Two calls of a conversation can have the same id,
  and then `toolCallId` doesn't tell a client which one is meant, also not by the turn in which the
  question stands or by which call is the newest. Your server knows: put the tool and its arguments into
  `message`, as far as this person may see them.
- **After the run's end, or without a run,** a question gets a paused turn of its own, at once:
  you need no `flush()` for it. One with `duringRun` and no run before it waits for the run, or
  for `flush()`. After a run that failed or was stopped the call no longer waits, so nobody is
  asked: `answers()` can't answer such a question.
- **After `flush()`, push only reports of your own,** none of the SDK's parts: they would open a turn
  that nothing closes.

### Tools that change something

**If a tool pays, deletes, sends or changes something, make its arguments required, give them
no default values, and let the tool itself refuse a call that lacks one.** Let it check the
values too, also when a person has approved the call: what people are shown can be less than
the model meant.

### What a tool's card can show

Beside the tool's `name`, a client gets on the call:

- **`title`:** the title you or the MCP server gave the tool.
- **`serverName`:** the name you gave the MCP client in `createMCPClient({ name })`. Without
  a name there is none.
- **`toolMetadata["agjson/view"]`:** where the tool's view is, if its MCP server declares one
  (MCP Apps). It is on the result, too. The SDK passes it on from `@ai-sdk/mcp` 2 on, with ai 7.
  For other tools your app can name a view with the option `toolView`, see
  [core's README](https://www.npmjs.com/package/@silverprotocol/core).
- **In `providerMetadata`:** `namespace` (OpenAI), the group a tool belongs to, and `caller`
  (OpenAI and Anthropic), if a program that the model wrote made the call. Two tools of one
  name in two groups are told apart by `namespace` only.

### Structured answers

With `output: Output.object({ schema })`, the SDK's stream holds the answer as text only. The
checked value is in `result.output`, which this package doesn't see. Create the normalizer with
`hostCompletion: true` and tell it when the run is done. The value is then stored with the turn,
as `outcome.result`:

```ts
import { streamText } from "ai";
import { VERCEL_HOST_ERROR, createVercelNormalizer } from "@silverprotocol/vercel-ai";
import type { AgEvent } from "@silverprotocol/core";

async function run(result: ReturnType<typeof streamText>, send: (event: AgEvent) => void) {
  const normalizer = createVercelNormalizer({ hostCompletion: true });
  let closed = false; // the run paused or failed by itself
  const push = (part: unknown) => normalizer.push(part as never).forEach((event) => {
    closed ||= ["turn.done", "turn.error", "turn.abort"].includes(event.type);
    send(event);
  });
  for await (const part of result.fullStream) push(part);
  try {
    push({ type: "__host_complete__", result: await result.output });
  } catch {
    if (!closed) push({ type: VERCEL_HOST_ERROR, message: "The answer failed." }); // it doesn't fit the schema
  }
  normalizer.flush().forEach(send);
}
```

- **While the answer is written, clients get it as text:** the pieces of the JSON. Nothing marks
  them as JSON, and the SDK's partial objects (`partialOutputStream`) are not in its stream.
- **The turn stays open until you say so.** Without the option it closes with the SDK's stream, and
  an answer that doesn't fit the schema looks like a success.
- **If you say nothing,** `flush()` closes the turn as the SDK ended it, without a result.
- **Say `__host_complete__` only when your result is good.** It overrides an error that came after
  the SDK's last part: your clients saw an `error` event, and the turn is then stored as a success.
- **A run that waits for an approval, or that failed in the stream,** has closed by then, and
  `result.output` rejects. Don't report that as an error, as above. If you do, it opens and closes
  nothing; your error is only shown live, as an `error` event.

### Results of MCP tools

A tool from `@ai-sdk/mcp` gives its result as one object. The normalizer takes it
apart, so your tool card shows the tool's own text and pictures:

| In the MCP result | On `tool.done` |
| --- | --- |
| `content` | `content`, one block for each part: text, image, audio, resource or resource link |
| `structuredContent` | `structuredContent` |
| `structuredContent`, if the tool or the result (`_meta.ui`) names a view (MCP Apps) | `uiData` too, because it is data for the view |
| `_meta` | `_meta`, unchanged |
| `isError: true` | `outcome: "error"` and `isError: true` |
| anything else | `_meta["vercel/mcpResult"]` |

A part, or a member of a part, that has no place in a block follows as a
`provider-raw` block. So does a picture or a sound whose `mimeType` is not of its own
kind, and a resource whose `mimeType` is malformed. A quoted parameter counts as malformed
here: write `text/plain; charset=utf-8`, without quotes.

**The SDK gives the model only the `content` of such a result,** not its `structuredContent`
(the first releases of `@ai-sdk/mcp` gave it both). If the model needs the data, let the server
repeat it as text in `content`.

**Two things your client has to take care of,** because the content comes from the tool's
server:

- **An SVG picture** (`image/svg+xml`) can hold scripts. Show it in an `<img>`, where
  they don't run, or clean it before you put it into the page.
- **A resource link's address isn't checked.** It can be any URI, `javascript:` included.
  Open only the kinds you expect, `https:` for example.

Up to 1.0.0-rc.19, `content` was the whole object as one JSON text and
`structuredContent` was the whole object: **code that read
`structuredContent.content` or `structuredContent.structuredContent` must change.**
Events you stored earlier keep the old form.

**If your server holds back parts of a result, check your filter.** The whole result was
in `content` and `structuredContent`. Now it is spread over `content`,
`structuredContent`, `uiData` and `_meta`, and all of the server's `_meta` is there,
where only its `ui` was before.

### What any other tool returns

This is for a tool that you write with `tool()`, also if its object only looks like an MCP result,
for a tool that the provider runs, such as a web search, **and for an MCP tool for which you give
`tools({ schemas })` an `outputSchema`:** the SDK then hands on the plain value alone, not MCP's result. It holds for each piece that a tool yields, too.

- **A text goes out as one `text` block in `content`.**
- **Every other value** (an object, a list, a number, `true`, `false` or `null`) is one `data` block
  there: `{ type: "data", name, data }`, with the tool's name and the value as it is. It stands inside
  the tool's result: go by that, and not by the `name` alone, which a `data` block of your own can have
  too.

**Up to 1.0.0-rc.36 such a value was in `structuredContent`, and in `content` as JSON text. Code that
read it there finds nothing now, and no error says so: read `data` of the block.** Events that you
stored earlier keep the old form (up to 1.0.0-rc.32 a text was in `structuredContent`, too), so read
both:

```ts
import type { AgBlock } from "@silverprotocol/core";

/** What a tool returned, from its result in a stored message. */
function valueOf(result: Extract<AgBlock, { type: "tool-result" }>): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent; // stored earlier, or an MCP tool's
  const [only] = result.content;
  return only?.type === "data" ? only.data : only?.type === "text" ? only.text : undefined;
}
```

If you name a view for the tool with `toolView`, the value is in `uiData` as well, also a text. That is
this package's own choice, for the view; the specification doesn't ask for it here.

**A failed call:** a tool of yours that throws has the text of its failure in `content` and `errorText`,
and no `data` block. A call that failed on a hosted MCP server has its record as a `data` block and the
text of the failure in `errorText`.

### Summaries of a long conversation

When OpenAI or Anthropic shortens a long conversation, clients get a block of the type
`compaction`: the sign that there is a summary now. It is stored with the message.

**The summary itself stays on your server,** unless you turn on `includeRawChunks` (see below).
The model wrote it for itself, and it can repeat anything that was said before, instructions
and private data included. OpenAI's is sealed and in `opaque`. To send Anthropic's text to all
clients, create the normalizer with `carrySummary: true`; it is then in `text`. Don't show it
as an answer.

### Sources and generated files

**A `source` event is a page or a document that a search found, or that the provider says the
answer rests on.** It comes when the SDK gives it, and it stays in `sources` of the stored
turn. **A source alone is not a citation.** One web search can give 29 of them for an answer
that cites one page. What the answer uses stands in `citations` of its `text.end`: links, and with
Anthropic also places in the documents you gave the model. Citations of other documents come in
`ext.vercel.citations`.

- **Titles, addresses and file names can be private,** for example from a file search. They
  go to every client that gets the events.
- **In an address, `[removed]` stands for a user name and a password, and for a known form of a key.**
  The rest stays as it was, also what signs a link to a stored file. A link that needed what was taken
  out may not open any more. A title or a file name that is nothing but an address is read the same way.
  This finds the usual forms, not every one.
- **Words stay as they came:** the answer, a quoted text, a title, a file name. So a login or a key can
  stand in them, and it goes out. Don't put one where a model or a page can repeat it. If one can stand
  there all the same, look through these texts on your server before you send the events.
- **The provider's terms can say how long you may keep sources,** and who may see them.

**A file that the model made is a block in the answer:** `image`, `audio` or `file`, with its
media type and its bytes as base64. It is stored with the message, at full size, and this
package sets no limit. If your files are large, put them into your own storage and send your
clients a link of your app instead.

- **A file of the model's thinking** isn't part of the answer. It comes in an
  `ext.vercel.frame` and isn't stored with the message.

### Google's search display

When Gemini answers from Google Search, Google gives HTML with search suggestions and asks
that you show it with the answer. It goes out as `display.required`, with `provider` and
`html`, just before the message closes, and it stays in `displayRequired` of the stored
turn. Google's terms say how to show it and how long you may keep it.

**This HTML comes from outside your app. Never put it into your page itself,** where a script
in it could run. Google's terms also set rules for how you show it, so read them first. Among
them: don't change the HTML, show the answer only together with it, and only to the user who
asked, and don't track clicks on it.

Which piece of the answer rests on which page is in the `citations` of the text, as with every
framework: each names its sources by `sourceIds`. Google says it only at the end of the step, so
the end of such a text (`text.end`) comes then, too. What Google searched for is in
`groundingMetadata` of the message's metadata, under Google's own names. So is a piece whose
page the SDK doesn't name as a source. Both are stored with the message, so Google's terms
count for them, too.

### What your clients receive, and what they don't

Everything below goes to every client that gets the events, beside the answer's text, the names
and titles of the tools, and why the run ended. Take out what they shouldn't see before you send
the events.

<!-- what goes out: begin (written by src/what-goes-out.test.ts, not by hand) -->
| What a client receives | Where |
| --- | --- |
| The model's thinking | `delta` of `reasoning.delta` |
| What the model gives a tool | `input` of `tool.args.assembled`; `delta` of `tool.args.delta` |
| The arguments that a call ran with, as they were, also those that a person changed in an approval | `executedInput` of `tool.done` |
| The whole result of your own tool | `content` of `tool.done` |
| The whole result of an MCP tool, its `_meta` included | `_meta` of `tool.done`; `content` of `tool.done`; `structuredContent` of `tool.done`; `uiData` of `tool.done` |
| What a tool that the provider runs found, such as a web search or a loaded page | `content` of `tool.done` |
| What a file search that the provider runs found, with the text of the documents (OpenAI, Google) | `content` of `tool.done` |
| What a tool's failure says. **Only with `carryErrorText: true`;** without it, a fixed text | `content` of `tool.done`; `errorText` of `tool.done` |
| What names or quotes a document the model was given: title, file name, media type, provider metadata | `citations` of `ext.vercel.citations`; `providerMetadata` of `source`; `source` of `source`; `providerMetadata` of `text.delta`; `providerMetadata` of `text.end`; `providerMetadata` of `text.start` |
| The address and title of a link or a web page | `source` of `source`; `citations` of `text.end`; `content` of `tool.done` |
| A file the model made | `block` of `content.block`; `ext.vercel.frame` of the kind `reasoning-file` |
| The summary of a long conversation (Anthropic); OpenAI's is sealed. **Only with `carrySummary: true`;** without it, the sign that there is one | `block` of `content.block` |
| Google's search display, which can hold what was searched for | `html` of `display.required` |
| What Google searched for, and which piece of the answer rests on which page | `metadata` of `message.metadata` |
| The provider's metadata on a text: ids, phase, signatures | `providerMetadata` of `text.delta`; `providerMetadata` of `text.end`; `providerMetadata` of `text.start` |
| A member of such metadata that is named as a cost. **Only with `carryCost: true`;** without it, it is left out | `block` of `content.block`; `ext.vercel.frame` of the kind `custom`; `providerMetadata` of `source`; `providerMetadata` of `text.delta`; `providerMetadata` of `text.end`; `providerMetadata` of `text.start` |
| Signed thinking and signed tool calls | `value` of `reasoning.opaque`; `signature` of `tool.args.assembled`; `providerMetadata` of `tool.done` |
| The provider's `itemId` of a thinking and of a tool call, and a call's `namespace` and `caller` | `providerMetadata` of `reasoning.end`; `providerMetadata` of `tool.args.assembled` |
| The text of an error, as your app, the SDK or the provider wrote it. **Only with `carryErrorText: true`;** without it, a fixed text | `message` of `error`; `error` of `ext.vercel.invalid-tool-call`; `message` of `turn.error` |
| The code of an error, such as `rate_limit_exceeded` | `code` of `error`; `code` of `turn.error` |
| Your reason for stopping a run | `reason` of `turn.abort` |
| The SDK's warnings about a request | `warnings` of `ext.vercel.warnings` |
| The model's name, the provider's id of the reply, and why it refused | `metadata` of `message.metadata` |
| What a waiting approval says about itself | `reason` of `hitl.ask`; `outcome` of `turn.done` |
| What your `toolApproval` policy decided, with the tool's input | `ext.vercel.frame` of the kind `tool-approval-request`; `ext.vercel.frame` of the kind `tool-approval-response`; `content` of `tool.done` |
| A message that your app adds during the run | `ext.vercel.frame` of the kind `steering-message` |
| The provider's own answer, if you set `includeRawChunks` | `ext.vercel.frame` of the kind `raw` |
| Every tool that a connected server offers, with its description (Anthropic). **Only with `carryToolList: true`;** without it, the sign that there is a list | `ext.vercel.frame` of the kind `custom` |
| What a provider that this version doesn't know may need back, by the names in the table below | `ext.vercel.frame` of the kind `custom` |
| What else the provider's metadata says of a thinking, a call, a result or a piece of text. **Only with `carryOriginal: true`;** without it, its name | `providerMetadata` of `reasoning.delta`; `providerMetadata` of `reasoning.end`; `providerMetadata` of `reasoning.start`; `providerMetadata` of `text.delta`; `providerMetadata` of `tool.args.assembled`; `providerMetadata` of `tool.done` |
| A part that this version doesn't know. **Only with `carryOriginal: true`;** without it, its name | `native` of `ext.vercel.unparsed` |
| A member that the SDK or a provider added, in its place, such as a text's metadata. **Only with `carryOriginal: true`;** without it, its name | `providerMetadata` of `text.start` |

**Left out,** unless `includeRawChunks` brings it back inside the provider's own answer:

- The request to the provider: its body, messages, headers.
- The provider's answer beside its id and model: headers, body, time, and the messages built from it.
- Speed figures of a step, and the provider's own form of the token counts.
- The provider's metadata of a step, but for Anthropic's reason to refuse and what Google says of its search: word probabilities, service tier.
- The text of the documents and pages that Google found, but for their titles and addresses.
- What the SDK's MCP client says of a tool, but for the server's name, the title and the address of its view: its hints, for example.
- The signature of a request for approval.
- What an error holds beside its text and code: address, request, headers, answer, cause.
- Which tools go on in the background after a step.
<!-- what goes out: end -->

**What this version doesn't know goes out by its name only.** A new part of the SDK, or a
member that the SDK or a provider added, comes as `ext.vercel.unparsed` with `unit`,
`reason` and `name`, and a member's name is told once in a run. Its content comes only with
`carryOriginal: true`: a part in `native`, a member each time in the place where it was. It can
hold anything that the provider writes, less known forms of keys, so turn that on only if every
client may see it. A cost is not in it, unless you also set `carryCost: true`. What your app, the
model or a tool wrote always goes out whole.

Not told, whatever you set: a new member of a text, a thinking, a call, a result or a step
itself, beside its `providerMetadata`, and one in the metadata of a step's end.

**The providers it knows:** OpenAI and Azure, Anthropic, Google and Vertex AI, xAI, Cohere,
Perplexity and OpenRouter. Of Amazon Bedrock it knows only what stands here. Their packages
read these members back for a later request.
"Recorded" means that a recorded run holds the member there. "Source" means that we found it
only by reading the provider package's code, so another one could be missing beside it. Azure
has OpenAI's, by the source. No notice tells of a member that is **not sent**. With
`carryOriginal: true` it goes out, but not from a step's end. Of a summary, Anthropic's `signature`
goes out only with `carrySummary: true`, together with the text that it signs. What this package does
with everything else is in [MAPPING.md](./MAPPING.md).

<!-- what goes back: begin -->
| Name | Read back by | In our events | Known from |
| --- | --- | --- | --- |
| `itemId` | OpenAI, Azure, xAI; it counts under any provider's name | sent: `text.start` `providerMetadata.*.itemId`, `text.delta` `providerMetadata.*.itemId`, `text.end` `providerMetadata.*.itemId`, `reasoning.end` `providerMetadata.*.itemId`, `tool.args.assembled` `providerMetadata.*.itemId`, `content.block` `block._meta["vercel/itemId"]` | recorded, @ai-sdk/openai 4.0.145, @ai-sdk/xai 5.0.70 |
| `phase` | OpenAI, Azure; it counts under any provider's name | sent: `text.start` `providerMetadata.*.phase`, `text.delta` `providerMetadata.*.phase`, `text.end` `providerMetadata.*.phase` | recorded, @ai-sdk/openai 4.0.145 |
| `reasoningEncryptedContent` | OpenAI, Azure, xAI; it counts under any provider's name | sent: `reasoning.opaque` `value` | recorded, @ai-sdk/openai 4.0.145, @ai-sdk/xai 5.0.70 |
| `encryptedContent` | OpenAI, Azure; it counts under any provider's name | sent: `content.block` `block.opaque.value` | source, @ai-sdk/openai 4.0.145 |
| `namespace` | OpenAI, Azure; it counts under any provider's name | sent: `tool.args.assembled` `providerMetadata.*.namespace` | source, @ai-sdk/openai 4.0.145 |
| `caller` | OpenAI, Azure, Anthropic; it counts under any provider's name | sent: `tool.args.assembled` `providerMetadata.*.caller` | source, @ai-sdk/openai 4.0.145, @ai-sdk/anthropic 4.0.129 |
| `signature` | Anthropic; it counts under any provider's name | sent: `reasoning.opaque` `value` | recorded, @ai-sdk/anthropic 4.0.129 |
| `signature` | Google, Amazon Bedrock; it counts under any provider's name | sent: `reasoning.opaque` `value` | source, @ai-sdk/google 4.0.149 |
| `redactedData` | Anthropic, Amazon Bedrock; it counts under any provider's name | sent: `reasoning.opaque` `value` | source, @ai-sdk/anthropic 4.0.129 |
| `redactedContent` | Amazon Bedrock; it counts under any provider's name | sent: `reasoning.opaque` `value` | source, @ai-sdk/amazon-bedrock |
| `thoughtSignature` | Google, Perplexity; it counts under any provider's name | sent: `text.start` `providerMetadata.*.thoughtSignature`, `text.delta` `providerMetadata.*.thoughtSignature`, `text.end` `providerMetadata.*.thoughtSignature`, `reasoning.opaque` `value`, `tool.args.assembled` `signature`, `tool.done` `providerMetadata.*.thoughtSignature` | recorded, @ai-sdk/google 4.0.149 |
| `interactionId` | Google; it counts under any provider's name | sent: `text.start` `providerMetadata.*.interactionId`, `text.delta` `providerMetadata.*.interactionId`, `text.end` `providerMetadata.*.interactionId` | source, @ai-sdk/google 4.0.149 |
| `processingId` | Google; it counts under any provider's name | sent: `ext.vercel.frame` `frame.providerMetadata.*.processingId` | source, @ai-sdk/google 4.0.149 |
| `processingCallId` | Google; it counts under any provider's name | sent: `ext.vercel.frame` `frame.providerMetadata.*.processingCallId` | source, @ai-sdk/google 4.0.149 |
| `serverToolCallId` | Google; it counts under any provider's name | sent: `tool.args.assembled` `providerMetadata.*.serverToolCallId`, `tool.done` `providerMetadata.*.serverToolCallId` | source, @ai-sdk/google 4.0.149 |
| `serverToolType` | Google; it counts under any provider's name | sent: `tool.args.assembled` `providerMetadata.*.serverToolType`, `tool.done` `providerMetadata.*.serverToolType` | source, @ai-sdk/google 4.0.149 |
| `citations` | Anthropic; it counts under any provider's name | sent: `text.start` `providerMetadata.*.citations`, `text.delta` `providerMetadata.*.citations`, `text.end` `providerMetadata.*.citations` | source, @ai-sdk/anthropic 4.0.129 |
| `from` | Anthropic; it counts under any provider's name | sent: `ext.vercel.frame` `frame.providerMetadata.*.from` | source, @ai-sdk/anthropic 4.0.129 |
| `to` | Anthropic; it counts under any provider's name | sent: `ext.vercel.frame` `frame.providerMetadata.*.to` | source, @ai-sdk/anthropic 4.0.129 |
| `reasoning_details` | OpenRouter; it counts under any provider's name | sent: `text.start` `providerMetadata.*.reasoning_details`, `text.delta` `providerMetadata.*.reasoning_details`, `text.end` `providerMetadata.*.reasoning_details` | source, @openrouter/ai-sdk-provider |
| `providerMetadata.anthropic.container` | Anthropic | **not sent** (on `finish-step`) | source, @ai-sdk/anthropic 4.0.129 |
| `providerMetadata.openai.responseId` | OpenAI | **not sent** (on `finish-step`) | source, @ai-sdk/openai 4.0.145 |
| `providerMetadata.google.interactionId` | Google | **not sent** (on `finish-step`) | source, @ai-sdk/google 4.0.149 |
| `runningToolResults` | every provider | **not sent** (on `finish-step`) | source, ai 7.1.21 |
| `providerMetadata.*.caller` | OpenAI, Anthropic | **not sent** (on `tool-result`) | source, @ai-sdk/openai 4.0.145, @ai-sdk/anthropic 4.0.129 |
| `providerMetadata.*.signature` | Google | **not sent** (on `tool-call`) | source, @ai-sdk/google 4.0.149 |
| `providerMetadata.*.signature` | Google | **not sent** (on `tool-result`) | source, @ai-sdk/google 4.0.149 |
| `providerMetadata.*.interactionId` | Google | **not sent** (on `reasoning-end`) | source, @ai-sdk/google 4.0.149 |
| `providerMetadata.*.interactionId` | Google | **not sent** (on `tool-call`) | source, @ai-sdk/google 4.0.149 |
| `providerMetadata.*.interactionId` | Google | **not sent** (on `tool-result`) | source, @ai-sdk/google 4.0.149 |
| `providerMetadata.*.serverName` | Anthropic | **not sent** (on `tool-call`) | source, @ai-sdk/anthropic 4.0.129 |
| `providerMetadata.*.reasoning_details` | OpenRouter | **not sent** (on `reasoning-end`) | source, @openrouter/ai-sdk-provider |
| `providerMetadata.*.reasoning_details` | OpenRouter | **not sent** (on `tool-call`) | source, @openrouter/ai-sdk-provider |
| `providerMetadata.*.reasoning_details` | OpenRouter | **not sent** (on `finish-step`) | source, @openrouter/ai-sdk-provider |
| `providerMetadata.*.annotations` | OpenRouter | **not sent** (on `finish-step`) | source, @openrouter/ai-sdk-provider |
<!-- what goes back: end -->

A `caller` of the type `direct` is left out: then the model itself made the call.

**What a request built from our events lacks because a member is not sent.** We had Google's package build
the next request with and without `signature`, and sent neither of them: in its Interactions
API a tool call and its result go without it. What Google says to that we don't know. We have
not tried the other ones.

**For the next request, keep the AI SDK's own messages; don't rebuild it from our events.**
Then nothing that a provider needs back can be lost here. For OpenAI, Anthropic and Google we
compared the lists with recorded runs: in the 9 that hold a real sealed or signed value (7 of
OpenAI, 1 of each other), our events carry it unchanged. We have not sent a rebuilt request to
a provider. For xAI, Cohere, Perplexity and OpenRouter we took the names from their code and
have not tested them.

**A provider that this version doesn't know:** a member that is sent, by the table above, goes out whole under
any provider's name, also under one that your app chose. Everything else goes out by its name
only. So if such a provider needs something back that no row names, an app that builds the next
request from our events loses it, and the notice doesn't say that it had to go back. With
`carryOriginal: true` it stays in its place. By their source, these packages read back something
that no row names: DeepSeek (`webSearchCall` of a call), Mistral (`name` and `function` of a
call that ran at the provider) and Open Responses (`reasoningSummary` and `reasoningContent` of a
thinking, `annotations` of a text). And such a member is not looked into: what
else such a provider writes under that name goes to every client. Two of the names are very
general, `from` and `to`: whatever such a provider puts there goes out,
less known forms of keys and a value that its name says to be a credential, such as `password`.
How large such a member may be isn't checked, so set a limit where you send the events.

**A `custom` part of a kind that this version doesn't know** goes out by its name, also if
something in it has to go back to the provider. Only of a provider that it doesn't know does
such a part go out with the members of its metadata that are sent by the table above, and with its kind;
what else is in it is named. If the kind isn't a plain word of at most 64 characters, only the
sign goes out that there was such a part.

**What a reply cost.** What a step's end says of it isn't sent, unless `includeRawChunks`
brings it back inside the provider's own answer. Elsewhere this package leaves out a member
that stands directly in a provider's metadata and is named as a cost, such as `cost`, `totalCost` or `costInUsdTicks`,
unless you set `carryCost: true`. No notice tells of it. It goes by
the name alone, so `costCenter` counts as one, too. For a cost deeper in it, or
on a thinking, a call, a result or a piece of text that isn't empty, set `carryOriginal: true` as
well. Not looked for: a cost inside a member that
goes back to its provider (the table above), because that one goes out whole. We have not tested
this with a real gateway.

### If a run fails

**Your clients get a fixed text, not the reason.** The reason can quote the request, with an
address or a key in it. So log it on your server, with `streamText`'s `onError` for a failed
run and inside your tools:

| What fails | What a client sees |
| --- | --- |
| The run or a reply | `error` and `turn.error` with "The request failed. Details are not shown." |
| A tool throws, or its MCP server can't be reached | `tool.done` with "The tool call failed. Details are not shown." |
| The model calls a tool in a way that can't be read | `ext.vercel.invalid-tool-call` with "The request failed. Details are not shown.", and the SDK's own failed result for the call as above |
| A call to an MCP server that OpenAI runs | the result as usual, with "The tool call failed. Details are not shown." in its `error` and its `output`, and as `errorText`. It counts as an error; the SDK itself gives it as a result like any other |
| Another tool that the provider runs, if its result says that it failed: `isError` or `is_error` is `true`, or its `type` ends in `error` | the result, with that sentence for each of its texts. It counts as a success, too |
| Such a result that only has an `error` | the result as it is, with that sentence for each text in its `error`, and for nothing beside it. It counts as a success, too |
| A program that the provider runs, by its exit code or outcome | what the program gave, without known forms of keys, without what signs a link to a file, and without a value that its name says to be a secret, such as `password`. It counts as a success, too |
| A file can't be downloaded | "Failed to download a file", with the HTTP status |

If a later part that this package only passes on repeats the exact words of such a failure, the
fixed text stands there, too. A part that came before the failure has gone out by then. Words that
look like a code, such as `failed` or `http_503` (up to 24 letters, digits, `_` and `-`), are left
alone in later parts.

If the error has a code, such as `rate_limit_exceeded`, clients get that too, as `code` or
`errorCode`. For a request that a provider refuses, that needs a provider that sends such a word:
OpenAI does. `retriable` says whether trying again can help, also after the SDK's own retries.

- **To give your users a reason, return it.** What a tool or an MCP server returns goes out,
  also when it says that something failed. This package can't tell the error your own tool
  throws from one of the MCP client, so it hides both.
- **In what a failed tool server or provider's tool gave, a value goes by its name, too:** under
  `password`, `api_key`, `token`, `secret` and the like, `[removed]` stands for a text, also for an
  ordinary word. What a tool of your own returns goes out as it came.
- **Not every failure of such a tool can be told from a result.** Some versions of a provider's
  package pass it on without a sign, and its words then go out as content: `@ai-sdk/google` before
  4.0.138, with the Interactions API. For ai 6 no version has the repair
  yet. So keep the providers' packages up to date.
- **To send every reason,** create the normalizer with `carryErrorText: true`. Do that only if
  all clients of the stream may read what a provider writes.
- **Known forms of keys and passwords are taken out of every such text,** with the option or
  without it. A key that has no known form stays, so don't rely on it.

A broken connection can make the SDK's loop itself throw. Then close the turn with a text of
your own, which always goes out:

```ts
import { VERCEL_HOST_ERROR, createVercelNormalizer } from "@silverprotocol/vercel-ai";

const result = streamText({ model, tools, messages: storedMessages });
const n = createVercelNormalizer();
const agEvents = [];
try {
  for await (const native of result.fullStream) agEvents.push(...n.push(native));
} catch (error) {
  console.error(error); // for your server's log, not for clients
  agEvents.push(...n.push({ type: VERCEL_HOST_ERROR, message: "The answer failed." }));
}
agEvents.push(...n.flush());
```

- **Never send the thrown error's own message.** This package sends it as your text. If you
  pass the error itself, clients get the fixed text.
- **If you stop the run yourself,** with `abort()` and no reason, the turn ends as `turn.abort` with
  `reason: "cancelled"`. A reason that you give to `abort()` goes out in its place, and so do the
  SDK's words for a time limit. You can also say it yourself: push `{ type: "__host_cancelled__" }`
  before `flush()`. A turn that is still open then ends as cancelled at once. If something of a tool
  still comes of that run, clients get only the notice `ext.vercel.unparsed`, with its name.
- **A tool can run on after a stop, and nobody is told.** Once you have called `abort()`, the SDK gives
  no result of a tool that was running. So stop the work itself, by the `abortSignal` that `execute`
  gets, or write down in your tool what it has done.
- **A stopped run counts fewer tokens than it cost.** Each finished step has its `usage` on
  `message.end`. The step that was stopped has none, because the provider counts at its end.
- **If you know what else was used,** add it as `usage` to that error event, in AgJSON's form or
  the SDK's. `turn.error` then has the sum of the finished steps and yours. Report only what the
  stream didn't: a step you report again counts twice. If a step was stopped, a
  count that you don't report is left out, because the steps' sum would be too low.
- **The total at a good end is the SDK's own, or there is none.** If a step reported no count at
  all, `turn.done` has no `usage`: the SDK counts such a step as 0, and its total would look whole.
  Then add up the `usage` of the messages. That is the least that the run used.
- **If a step reported only some of its counts, the SDK's total stays,** and the missing ones are in
  it as 0. Each step's own numbers are on its `message.end`. The packages for OpenAI's Chat API and
  for Google already put a 0 there for a single count that is missing.
- **What a tool uses itself is in no count.** If a tool's `execute` asks a model or runs an agent, the
  SDK's total doesn't have those tokens, so `turn.done` doesn't either. Your app gets them in the
  tool, as `totalUsage` of that inner run, and adds them up itself.
- **For an error that you report the SDK gives no total,** so this package makes the sum, and leaves
  out a count that a step doesn't report.

**Known forms of keys are removed from what a provider or the SDK writes beside the answer,**
such as the metadata of a text or the details of a refusal, and from the words of a question for an
approval and of a no. Such a key, and a login in an address, goes from the name of a member, too. Not from what a later request has
to return unchanged: a signature, a sealed value, a quote in a citation. Nor from the ids by which
calls, texts and messages are found, or from content: what the model, a tool, a page or your app
wrote. The address of
a source or a citation is the exception: `[removed]` stands there for a user name and a password, and
for a known form of a key.

### When your step limit stops the run

**A run that your `stopWhen` ends looks finished:** the turn closes as a success, with the finish
reason `tool_call`. The SDK says only that a condition was met (`ext.vercel.stopped-by` with
`stop-condition`, from ai 7.0.181), and a condition can as well be the end that you wanted. So
make your limit with `stepLimit()`. The turn then closes as an error with the code `step_limit`,
the same with every framework:

```ts
import { streamText, type LanguageModel, type ModelMessage, type ToolSet } from "ai";
import { createVercelNormalizer, stepLimit } from "@silverprotocol/vercel-ai";
import type { AgEvent } from "@silverprotocol/core";

async function runWithLimit(options: { model: LanguageModel; messages: ModelMessage[]; tools: ToolSet }, maxSteps: number, send: (event: AgEvent) => void) {
  const limit = stepLimit(maxSteps); // one for each run
  const result = streamText({ ...options, stopWhen: limit.stopWhen });
  const normalizer = createVercelNormalizer({ stepLimit: limit });
  for await (const part of result.fullStream) normalizer.push(part).forEach(send);
  normalizer.flush().forEach(send);
}
```

A run that ends by itself at its last step, or that waits there for a person, is not touched. Other
conditions can stand beside it: `stopWhen: [limit.stopWhen, hasToolCall("done")]`. If your app stored
such runs as successes until now, they are stored as errors from then on.

### What still waits or runs when the turn has closed

- **A tool of the client's, one without `execute`:** the turn closes as paused, and `openCalls` in
  its outcome names the call. It is no question, so `asks` doesn't have it. On your server,
  `openAsks()` lists it. If your app gets the result without `createVercelInput()`, tell the next
  run's normalizer before the run's own parts, or the card stays without one:
  `push({ type: "__host_tool_result__", result: { toolCallId, content } })`.
- **An agent that works inside a tool of yours** is one tool call for your clients. If your tool
  yields its progress, each piece is a new `tool.done` with `preliminary: true`. It replaces the
  one before, so it has to hold everything so far. The inner agent's own calls and texts are not events
  of the run, so keep what it yields small.
- **If your server stops while such a tool runs,** the card keeps the last piece, marked `preliminary`,
  and nothing says that the call was given up: end a spinner there when its turn has closed. When a
  later run gives the call's result, it stands beside that piece. **Clients with a version before
  1.0.0-rc.33 stop there** and show neither the result nor the answer after it. For them, send a
  `messages.snapshot` before that run, with the `messages` and `turns` of your own fold and `seq: 0`,
  and store it with the events.
- **Work that your tool started and that ends after its result** changes nothing on the card. Tell
  clients with a `tool.late.result` of your own: it holds the `threadId`, the `toolCallId` and a
  `status`, which is `completed`, `failed`, `stopped` or `unknown`.

### If you turn on `includeRawChunks`

**Don't forward these parts to your users.** The SDK then adds the provider's own answer to
the stream, and this package sends each piece as `ext.vercel.frame` of the kind `raw`. It can
hold your system prompt, your tool descriptions, the model's settings and the cost: OpenAI,
for one, repeats its `instructions` and your tools.

- **Send `{ type, seq }` in the place of such an event.** Do not leave it out: a missing
  event leaves a gap in `seq`, and the client stops updating until it gets a snapshot.
- **Only what can repeat your request is cleaned:** known forms of keys in an error, and there the
  value under a name such as `password` or `api_key`, and the authorization and headers of an MCP
  server's settings. The rest is as the provider sent
  it, so a login or a key that the model, a tool or a page writes stays in, also in an address.

### If you turn on `streamRetries`

**Without a sign from you, the user sees the broken piece and the new answer, one after the
other.** With `streamRetries` (ai 7) the SDK starts a reply again that failed in the middle. What
it had already sent stays in its stream, and nothing there marks the new start: it looks the same
as a reply with two texts, also in the stored message.

The SDK has a part that says it, `reset-step`, but doesn't send it here itself. So put it in. The
broken message then goes (`message.remove`), and the new answer has one of its own:

```ts
import { openai } from "@ai-sdk/openai";
import { streamText, wrapLanguageModel, type LanguageModelMiddleware, type TextStreamPart, type ToolSet } from "ai";

// One for each run. It marks a reply that begins again after one without an end.
function retrySigns() {
  const kind = "app.again"; // the mark on its way through the SDK
  let isBroken = false;
  const middleware: LanguageModelMiddleware = {
    specificationVersion: "v4",
    wrapStream: async ({ doStream }) => {
      const [isAgain, reply] = [isBroken, await doStream()];
      isBroken = true;
      return { ...reply, stream: reply.stream.pipeThrough(new TransformStream({
        transform(part, out) {
          if (part.type === "finish") isBroken = false;
          out.enqueue(part);
          if (isAgain && part.type === "stream-start") out.enqueue({ type: "custom", kind });
        },
      })) };
    },
  };
  const transform = () => new TransformStream<TextStreamPart<ToolSet>, TextStreamPart<ToolSet>>({
    transform: (part, out) => out.enqueue(part.type === "custom" && part.kind === kind ? { type: "reset-step" } : part),
  });
  return { middleware, transform };
}

const signs = retrySigns();
const result = streamText({
  model: wrapLanguageModel({ model: openai("gpt-6.2-sol"), middleware: signs.middleware }),
  experimental_transform: signs.transform,
  streamRetries: 2,
  tools, messages: storedMessages,
});
```

- **`await result.responseMessages` leaves the broken piece out** in any case. Take the messages
  for the next run from there.
- **If your users watch the answer arrive and you don't want this, leave `streamRetries` off,**
  which is the default. `maxRetries` still repeats a request that fails before any output.

### Content that your app shows beside the answer

**What you write into the SDK's own UI stream doesn't reach clients of this package:** a `data-*`
part, `messageMetadata`, or a source or file that you add with `writer.write()`. They are never in
the stream that `streamText` gives, and this package has no way to add them while the run goes on.

After the run you can: with a turn of your own that holds a notice from your app. Clients then
show it below the answer, and it is stored with the conversation. No model reads it.

```ts
import type { AgBlock, AgEvent } from "@silverprotocol/core";

// `lastSeq`: the `seq` of the last event that you sent for this run, `flush()` included.
function noticeOf(threadId: string, lastSeq: number, content: AgBlock[]): AgEvent[] {
  const [turnId, messageId] = [crypto.randomUUID(), crypto.randomUUID()];
  const events = [
    { type: "turn.start", turnId, threadId },
    { type: "message.start", id: messageId, role: "notice", noticeSource: "host", turnId, threadId },
    ...content.map((block) => ({ type: "content.block", messageId, turnId, block })),
    { type: "message.end", id: messageId },
    { type: "turn.done", turnId, outcome: { type: "success" }, finishReason: "stop" },
  ];
  return events.map((event, i) => ({ ...event, seq: lastSeq + 1 + i }) as AgEvent);
}

const weather = noticeOf("thread-1", 41, [{ type: "data", name: "weather", data: { city: "Turin", celsius: 9 } }]);
```

- **Use the `threadId` of your normalizer,** and send these events right after those of `flush()`,
  before the events of any other run.
- **For progress during a run, let a tool of yours yield it:** the tool's card then shows each piece.

### Files on your server

To give your users a file that the agent made, see
[Files on your server](https://github.com/silverprotocol/typescript-sdk#files-on-your-server).
A plain tool that returns an object with the link puts it into a `data` block of its result; an
MCP tool can return a `resource_link`, which becomes a `resource-link` block.

### Block ids

Text and reasoning ids are the SDK's own, except that a block whose id the run has
already used gets `<message id>:<id>`. Versions before this rule sent the repeated
id, so if you match blocks by id without folding, expect new ids for those blocks.
Tool call ids are never changed: a call that arrives after a block with the same id
still makes the fold ask for a resync. No provider we know of does that.

### Signed reasoning

Anthropic and Gemini sign parts of a reply and expect them back on the next request.
OpenAI (also at Azure) and xAI encrypt their thinking and find a thinking or a call again by its id.
The events and the folded messages carry those values. They are found by member name
(`signature`, `redactedData`, `redactedContent`, `thoughtSignature`, `reasoningEncryptedContent`,
`itemId`), under any provider's name:

| From | Where |
| --- | --- |
| Anthropic and Amazon Bedrock thinking | the `reasoning` block's `opaque`, kind `signature`, or `redacted` for redacted thinking |
| Gemini thinking | the `reasoning` block's `opaque`, kind `signature` (from the provider's code; no live run has shown one) |
| Gemini tool call | the `tool-call` block's `signature` |
| Gemini tool result or text | that block's `providerMetadata`, as `thoughtSignature` |
| Call and result of a tool that Google runs | that block's `providerMetadata`, as `serverToolCallId` and `serverToolType` |
| OpenAI, Azure and xAI thinking | the `reasoning` block's `opaque`, kind `encrypted`, and its `itemId` in the block's `providerMetadata` |
| OpenAI, Azure and xAI tool call | that block's `providerMetadata`, as `itemId` |

An `itemId`, or one of the last two, that looks like a key or is longer than 512 characters is
left out.

This package doesn't turn them back into a request: for that, keep the AI SDK's own
messages. A stream that stops inside a thinking block, with no closing part, loses
that block's value.

They are opaque: a client has no use for them, and needn't be shown them. If you send
your clients the events, these values go along.

### Events stored by an earlier version

Versions 0.7.0 to 0.12.17 and 1.0.0-rc.1 to 1.0.0-rc.16 could give two text or
reasoning blocks of one run the same id, mostly when a model thought, called a tool and then answered.
The fold rejects the second block: that answer is missing from the folded result,
the turn stays open, and later runs folded into the same `Reducer` are lost too.
Upgrading doesn't change events you already stored, but you can repair them before
you fold them:

```js
// Pass ALL stored events of a conversation, in the order they were emitted.
function repairBlockIds(events) {
  let used = new Set();
  let current = new Map();
  return events.map((event) => {
    if (event.seq === 0) { used = new Set(); current = new Map(); } // a new run
    const [, kind, part] = /^(text|reasoning)\.(start|delta|end|opaque)$/.exec(event.type) ?? [];
    if (kind === undefined) return event;
    const key = `${kind}:${event.id}`;
    if (part === "start") {
      let id = event.id;
      for (let n = 1; used.has(id); n++) id = `${event.id}:repeat-${n}`;
      used.add(id);
      current.set(key, id);
    }
    return { ...event, id: current.get(key) ?? event.id };
  });
}
```

It needs the stored events: a folded result that lost the answer doesn't contain it.
A repaired block gets a new id, such as `0:repeat-1`.

Versions up to 0.12.25 and 1.0.0-rc.1 to 1.0.0-rc.16 put the `signature` of an approval
request, a credential, into `ext.vercel.frame`. If you stored such events, don't send
that content to a client: where the frame's `kind` is `tool-approval-request`, send
`{ type, seq }` in its place. Do not leave the event out: a missing event leaves a gap in
`seq`, and the client stops updating until it gets a snapshot.

## Answering an approval

**An answer counts only for the pause it was given for, and only once.** A call id is not
guaranteed to be new: a server, a gateway or a model may use one again. An ask id made from
it is then the same, but the request is another one.

These rules hold whichever way you answer. `createVercelInput()` keeps those on the messages for
you. `closeCalls()` below is for an app without it: `close()` does the same and more.

- **Keep each answer with its pause:** under your own ids for the session and the run,
  together with the `askId`. Never use an earlier answer for a new request, even if the
  `askId` is the same.
- **A copy of a session** (a fork, or a resumed or restored session) carries its open
  requests with their ids. An answer given in one does not count in the other.
- **Run the call that you saved when the run paused,** not one that you look up by its id
  later.
- **Before it runs, compare its tool and arguments with what the user was shown.** Take what
  will run from the saved call, not from the card. If they differ, and the user did not edit
  them, ask again.
- **Remove the open request from your store before the call runs,** in one step that only
  one server can win. Otherwise the same yes can run the call twice, for example after a
  restart. If the server stops after that step, the yes is used up, and your app can't tell
  whether the call ran: check that first, then ask again if it did not.
- **An answer that finds no open request runs nothing.** When a pause is over, delete what
  is left of it, its answers too.
- **A provider's or framework's id is sent as it is.** Your server must never fetch, cancel or
  delete by an id that a client sent without checking that the id belongs to that client's
  conversation.
- **Check who answers.** An answer counts only when your server has checked that this
  person may give it: that they may see this session, and may approve this call. Knowing
  an `askId` is not a permission. Another agent, also one that calls yours, is never that
  person.
- **Only your server writes an answer.** Build the message for the framework yourself,
  from the text of the client's message and from files as parts that your server builds.
  Never pass on its parts as they came, a tool result, a history or a saved run that a
  client sent: one of them can be the answer to an open request, or a result that the
  client wrote itself. A call then runs without a yes, or looks as if it had run.
- **A client's text is still the client's.** Some frameworks act on what a text or a part
  names, for example by fetching an address. Check it first, and build every part on your
  server.
- **A stopped or failed run ends its pause.** When a person stops a run, your app gives it
  up, or the run fails after it has asked, delete its open requests from your store, saved
  ones too, before anything else runs: an answer that arrives later must find no open
  request. Where the framework still holds a question that nobody has answered, close it
  there as refused, without starting a run: the model must not get a turn, and no other
  tool may run. A request that already got its yes may have run: never answer it again,
  and never report it as refused; find out whether it ran, or tell the model that it may
  have.
- **If two requests of one pause have the same `askId`,** refuse both.
- **To remember a permission,** such as "always allow", store your own rule about the
  tool, its server and its input, never an old answer.
- **Answers that you have stored so far:** delete those that are not tied to one pause, and
  ask again for requests that are still open.

**With the AI SDK:**

- **Build each message on your server,** from the client's text and from files that your server
  loaded. Never pass on a message that a client wrote. Otherwise a client can answer its own
  approval, or make the model believe that a tool ran.
- **Take the history from your own store, never from the client.** The SDK's chat transport
  sends the whole list of messages from the browser by default. A client can change that list,
  and a tool then runs with other arguments, or without the model ever having called it.
- **Never pass on a file address that a client sent.** Load the file on your server from a place
  you trust, and give the SDK its bytes. Otherwise your server fetches an address that the
  client chose.
- **Set `experimental_toolApprovalSecret` in every app that asks for approvals.** It makes the SDK sign each approval request and check the signature when the
  answer comes back, so a request that your server did not make, or whose arguments were
  changed in the stored messages, runs nothing. It covers no more than those messages, and
  does not replace the points above: a client can still answer a real request, and the rest of a
  history is not signed.
- **If your own code changes what a tool gets, do it where the person is then shown what will run:** in
  `experimental_refineToolInput` (ai 7), in the tool's schema, or in a middleware around the model. The card
  then has the value as the tool's schema adjusted it. **Never
  change the input object in a callback,** such as `needsApproval`, `onStepFinish` or `onToolExecutionStart`:
  only look at it there. Otherwise a person can say yes to one thing, and the tool runs with another.
  If the SDK's request already has other arguments than the card, the question ends with "Not all details
  of this call can be shown." and so on, also if a transform of your own rewrote only one of the two; of a later change it can't say anything. The result says afterwards what the tool ran with (`executedInput`). For that to be right, give
  new messages back in `prepareStep`, and leave the objects in the old ones as they are; or the result
  can name arguments that the tool never got.
- **After Stop, when a run fails, or when the user writes something new instead of answering,
  take the open requests out of your store first.** That is what stops a late yes; a refusal in
  the messages does not. A yes that comes later still runs the tool, also after the user's next
  message, if the run had ended with its question, if the provider reported an error after the
  question, or if the stream ended without a finish.
- **Then store `closeCalls()` (at the end of this section), and start no run for it.** It
  writes a refusal for each call that waited: no model is asked, no tool runs, and the user's
  next message works. A no that you send through `streamText` instead gives the model a turn,
  and it can run tools that need no approval although the user pressed Stop. With nothing
  stored, the next message fails.
- **A run that you stop before it ends, or whose connection breaks, still has its finished
  steps.** Its `responseMessages` can fail, so collect them during the run (below). Without them the
  model doesn't know which tools have run, and may run them again.
- **`closeCalls()` leaves out a tool that the provider runs,** such as a hosted MCP tool: a
  refusal would reach the provider as a result without its call. The next request then doesn't
  mention that call. We saw this in the requests that the SDK makes for OpenAI; what the
  service itself does with a request left open, we have not run.
- **A yes for such a tool goes out again with every later request.** So if the run with that yes was
  stopped or broke off, and brought no result of the tool, set `approved: false` on that answer in your
  stored messages before the next run; a no behind the yes isn't sent. Otherwise the tool can still run,
  also after Stop. `close()` of `createVercelInput()` does it for you, also if a part of the reply is
  stored. How the provider takes a no after a yes, we have not run.
- **If the run that you started with an answer fails or is stopped, keep its results.** The
  approved tools have run by then, and without their results the model may ask for them again.
  Never report such a call as refused. If the run ended with an error that the provider
  reported, `responseMessages` has them. Otherwise store your answers, then
  `closeCalls(seen, answers)`, then `finished` from below: `seen` are the parts of that run's
  stream. With ai 6, `finished` has these results already: use `closeCalls()` only if it is empty.
- **The SDK accepts the same answer again,** also with the secret, and the tool then runs
  again. "Only once" is your check: remove the ask from your store before you start the run
  that answers it.
- **Wait until every ask is decided.** The example above sends a no for each one that isn't.
- **To offer "once" and "always",** see
  ["Once" or "always"](https://github.com/silverprotocol/typescript-sdk/tree/main/packages/core#once-or-always-the-modes-of-an-approval):
  `grantModes` of the normalizer, `grantModes: true` of `createVercelInput()`, and the paused
  turn's `asks` from your store as `host.asks`. For a question that your app reports itself, name
  its tool: `{ type: "__host_ask__", ask, toolName, serverName }`. What is special here: your function gets the MCP
  server's name, but `granted` has only the tool's name, because the SDK's stored messages don't
  name the server. Within one run a name is one tool, the one that stands in `tools` under it. So
  look its server up in the `tools` of the run in which the person said yes, and store both. A
  rule under the name alone lasts longer than the run, and tomorrow the same name can be another
  tool. The SDK has no memory of a yes
  itself: ask your rules in `needsApproval` of the tool, or with ai 7 in `toolApproval`.
- **The `askId` is the SDK's `approvalId`.** For your own tools it is random and new for
  each request. For a tool the provider runs, the provider makes it.
- **What the user has to see** is on the SDK's approval request: `toolCall.toolName` and
  `toolCall.input`.
- **If two calls of one reply have the same `toolCallId`,** answer no to every request of
  that reply.

**The finished steps of a run that was stopped or broke:** store `finished` if `responseMessages`
fails. A step counts once its tools have run. What the model wrote in the step that was cut is
not in it, nor a tool that ran there.

```ts
import { streamText, type ModelMessage } from "ai";

const finished: ModelMessage[] = [];
const result = streamText({
  model, tools, messages: storedMessages,
  onStepFinish: ({ response }) => {
    finished.push(...response.messages); // with ai 6, first: finished.length = 0
  },
});
```

`onAbort` has the same steps, but only for a stop, not for a broken connection.

`calls` are the `tool-call` parts of the replies that asked, `asks` their requests:

```ts
// What became of the calls that waited, for your stored messages. It asks no model and runs no tool.
function closeCalls(seen: TextStreamPart<ToolSet>[] = [], answers?: ToolModelMessage): ToolModelMessage[] {
  const results = storedMessages.flatMap((m) => (m.role === "tool" ? m.content.filter((p) => p.type === "tool-result") : []));
  const waiting = calls.filter((c) => !results.some((p) => p.toolCallId === c.toolCallId && p.toolName === c.toolName));
  const content = asks.flatMap((ask) => {
    const at = waiting.findIndex((c) => c.toolCallId === ask.toolCallId); // each call once: two can have one id
    const call = at < 0 ? calls.find((c) => c.toolCallId === ask.toolCallId) : waiting.splice(at, 1)[0];
    if (call === undefined || call.providerExecuted) return []; // a tool that the provider runs needs nothing here
    const part = seen.find((p) => (p.type === "tool-result" && !p.preliminary || p.type === "tool-error") && p.toolCallId === call.toolCallId && p.toolName === call.toolName);
    const yes = answers?.content.some((a) => a.type === "tool-approval-response" && a.approvalId === ask.askId && a.approved);
    const output = part?.type === "tool-result" ? { type: "json" as const, value: part.output ?? null }
      : part ? { type: "error-text" as const, value: "The tool failed." }
      : yes ? { type: "error-text" as const, value: "Unknown: this may have run. Check before you try again." }
      : { type: "execution-denied" as const };
    return [{ type: "tool-result" as const, toolCallId: call.toolCallId, toolName: call.toolName, output }];
  });
  return content.length > 0 ? [{ role: "tool", content }] : [];
}
```

## From a client's input to `streamText`

**`createVercelInput()` turns an AgJSON input into what `streamText` takes,** and says what it
can't take. It starts no run and stores nothing: your app does. It keeps the rules above about
ids, sets of answers, files and roles; who may answer, and that an answer counts once, stay
your part.

**Tell your clients what became of each input,** with `input.update`. Between two runs your server
sends it itself. While a normalizer writes the stream, push `{ type: "__host_input_report__", inputs }`
into it after the run's end, and it gets its place and its number. An `ext.vercel.unparsed` with that
name means that it wasn't sent: `unplaced` because a run is still open, `malformed` if it couldn't be
read. See [How an input stands](https://github.com/silverprotocol/typescript-sdk/tree/main/packages/core#how-an-input-stands).

```ts
import { streamText, type LanguageModel, type ModelMessage, type ToolSet } from "ai";
import type { AgGiven, AgHostWord } from "@silverprotocol/core";
import { createVercelInput, createVercelNormalizer } from "@silverprotocol/vercel-ai";

const input = createVercelInput({ clientTools: ["pick_color"] });

// `stored`: the AI SDK's messages of this conversation, from your store. `given`: what came for this pause.
// `replace`: your store puts the new messages in place of `stored`, in one step, and gives `false` if `stored` isn't there any more.
async function goOn(stored: ModelMessage[], given: AgGiven[], host: AgHostWord<never>, replace: (messages: ModelMessage[]) => Promise<boolean>, model: LanguageModel, tools: ToolSet) {
  const { native, notApplied, report } = input.answers({ messages: stored }, given, host); // throws while an answer is missing
  for (const { path, reason } of notApplied) console.warn(path.join("."), reason);
  if (!(await replace(native.messages as ModelMessage[]))) return undefined; // another server was first: start no run, or a tool runs twice
  const normalizer = createVercelNormalizer();
  const events = report.flatMap((one) => normalizer.push(one as never)); // send these first
  return { events, result: streamText({ model, tools, messages: native.messages }), normalizer };
}
```

- **Push each entry of `report` into the next run's normalizer, before the run's own parts.** The
  SDK's stream says nothing of a result that a client gave, of one that you saved, or of a call that
  may have run. Without the report, the card of such a call stays without a result.
- **`openAsks({ messages })`** lists what is open, with the ids that the stream had. A call of
  your own tool without `execute` is in it too, as kind `form`; name these tools in
  `clientTools`, or no client can send their results. Name only tools without `execute` there.
  `toolCall` holds the tool's `name` and the model's `input`, as the SDK's messages have it. It is for your server: you
  decide what a client may see of it. `missing` of `check()` doesn't have it. After a person has changed the arguments, `input` isn't there.
- **For a tool in `clientTools` a yes is refused, also if the tool has `needsApproval`.** Only the
  client's result, or a no, settles it. That is so for the AI SDK, which can't go on after a yes
  without a result; with another framework it can be otherwise. Such a yes is in `refused` as
  `reply-not-applicable`, and the question in `missing` has `runBy: "client"`: tell the sender that
  the tool's result is what's missing. To ask the person first, let the client ask before it runs
  the tool. If such a call can't be shown whole, its question ends otherwise in `openAsks()` than it did
  live: it says that the call shouldn't run. The stream can't know which tools your clients run.
- **A client's tool can give text and data** (`content` and `structuredContent`). The model gets
  both, and so does the card. Pictures and files go to the card. The model gets them only with
  `resultFiles`: `"file"` with ai 7, `"file-data"` with ai 6. Try it with your provider first: some
  write a file in a result into the request as text, which can be very long. Only a file's bytes
  are taken, never a link.
- **`check()`** says the same as `answers()` without throwing: what is missing, refused or left
  out. Ask it with each answer that comes.
- **`host.started`** are the calls that already had a yes and may have run before your server
  stopped, by the `key` of `openAsks()`. They don't run again, and the model is told that the
  result isn't known. Say `[]` if there are none.
- **Before you start the run, put `native.messages` into your store in place of the pause's
  messages,** as `replace` does above, in one step that only one server can win. They hold the yes. If your server then
  stops, `openAsks()` lists such a call with `mayHaveRun: true`. Don't show it as a question.
  Only `host` can settle it: `started` if it may have run, or `finished` with the result you
  saved. Until then `answers()` throws. With the pause's own messages nothing would show that
  there was a yes, and the same yes could run the tool twice. When the run is done, add its
  messages.
- **If your own record says that such a call did not run, the person is asked again:**
  `askAgain({ messages }, [key])`. It starts no run. Save `native.messages` in place of the
  stored ones, in the same way, then push each entry of `report` into a new normalizer and call
  its `flush()`: clients get the question, and its `message` begins with why it comes again. The
  old yes is gone, not
  only marked: the question has a new id, and the SDK itself refuses the old one, also with
  signed approvals. That message names the tool, but not the arguments. So show the person what will
  run, too: `openAsks()` has it in `toolCall`. A new yes runs the call once. For a plain no, ask again first, then `deny`
  with the new key.
- **If your server stops after you saved the new question and before clients got it,** call
  `askAgain()` once more, with the new key that `openAsks()` gives. It makes no second question
  and no second id: the messages stay as they are, and `report` shows the same question again.
  Use a new normalizer each time, and if you set `invokeId`, a new one of those too: a client
  takes nothing more for a turn that it has already seen end.
- **`askAgain()` refuses two calls (`not-offered`),** because the SDK can't run them safely any
  more: one behind which a message of the person or a later reply already stands, and one that
  the provider runs. For those say `started`: the model hears that the result isn't known, and
  the person can ask for it anew. A call that is still unsettled when a later run asks
  something new stays open beside it, and `answers()` needs a word for both. For a tool that
  the provider runs we have not tested this.
- **Once a message of the person stands behind a question in your store, `answers()` takes no
  yes to it** (`not-offered`): the SDK would run the tool and then fail. So end the question
  with `close()` before you store the message. If the message is stored already, say no with
  `deny`: `answers()` puts the no before the message, and the run goes on. What `close()` gives
  would come too late there. If the person still wants the call, they ask for it anew.
- **After a restart, never give stored messages with a yes to `streamText` yourself.** The SDK runs
  a tool for a yes that it finds in the last message. Let `answers()` prepare them.
- **Changed arguments** need `checkEdit(toolName, input)`: give back what the tool's schema makes
  of them, or `undefined` if they don't fit or this person may not ask for them. The call runs only
  if the schema leaves them as the person wrote them. With `experimental_toolApprovalSecret` they
  are always refused, because the signature covers the original. **If you set that secret, say
  `signedApprovals: true` here, too:** the converter can't see the secret, and `support.editedInput`
  would tell your clients to offer what can't work. `checkEdit` isn't asked then. The switch only
  says how your app is set up; it signs and protects nothing. The card keeps the model's own
  arguments, and its result says what the call ran with (`executedInput`). So every client can read what a
  person writes there: tell them, and don't ask for a password that way. `checkEdit` can't be
  `async`: a promise counts as a no.
- **A new message beside the answers** needs `steering: true` and ai 7.0.154 or later. Give each
  message in `native.steer` to `steer()` of a new `experimental_createSteering()` before the run
  starts. The SDK's messages of that run don't hold it: store it yourself, between the results and
  the answer. Without steering it is refused; send it as the next input.
- **`close({ messages }, host)`** ends a pause without a run. You need it when a person pressed
  Stop, wrote something new instead of an answer, or your app gave the pause up: while a call has
  no result, the SDK's next run fails. Take the open requests out of your store first, then put
  `native.messages` in place of your stored messages. No model is asked, and no tool runs. Then tell
  your clients, or the question still looks open: push each entry of `report` into the next run's
  normalizer before the run's own parts. Without a next run, push them into a new normalizer, then
  `{ type: "__host_complete__" }`.
- **For a message during a run** (`interject`), see [below](#a-message-while-the-run-goes-on).
- **`messages()` and `settings()`** are for a new run. Of a file, its bytes are passed on.
- **This package doesn't limit how much a message may hold.** Your server does, before it reads the
  request: see [core](https://github.com/silverprotocol/typescript-sdk/tree/main/packages/core#stored-records-and-inputs).
- **`stop()` only says what to call.** Check yourself that this sender may stop that run.
- **A link to a picture or file is left out unless `allowLink(url)` says `true`. Allow only hosts that
  you know,** over `https:`. If the provider takes such links, its servers open it. If not, **your own
  server does.** A check of the address alone isn't enough: a host that you don't know can lead to an
  address inside your own network, by its name or by a redirect, and the sender would reach through your
  server what they can't reach themselves. The link stays in your stored messages, and each later run
  opens it again. A link to a file that is no picture needs its `mediaType`. A link in the result of a
  client's tool is always left out.
- **A file that was uploaded to the provider before is left out unless you allow it,** see
  [A file that was uploaded before](#a-file-that-was-uploaded-before).
- **A client sets nothing of a run unless you let it.** Say in the setup what a sender may choose:
  `temperature: true`, `topP: true`, `stopSequences: true`, `toolChoice: true`, `reasoning: true`
  (ai 7), a model through `model(name)`, and with `maxTokens` the most output tokens that it may
  ask for in one reply. That the model has to call one particular tool, a sender can say only of
  the tools in `toolChoiceNames`. `settings(run)` puts only these into `native`. The rest, and a
  higher number, is in `notApplied`. If not every person may choose the same, make a converter for
  each kind of person.

### A file that was uploaded before

**With ai 7, a user's message can name a file that the provider has already.** The function
`uploadedFile` says which file an id stands for. **It gets the id alone, and not who sent it. So make
the converter for each request, with only this person's files:**

```ts
import { createVercelInput } from "@silverprotocol/vercel-ai";

// What `uploadFile()` gave as `providerReference`, such as { openai: "file-…" }, by the id that you gave the client.
type Uploads = ReadonlyMap<string, Record<string, string>>;

// `loadFiles`: the files of this one person, from your store. `userId`: from your own sign-in, never from the input.
async function converterFor(userId: string, loadFiles: (userId: string) => Promise<Uploads>) {
  const files = await loadFiles(userId);
  return createVercelInput({ uploadedFile: (fileId) => files.get(fileId) });
}
```

- **Never look in the files of everybody.** The id of any file in your account would then open it to
  whoever sends that id.
- **The model gets only what your function gives,** never the id that was sent. Without the function,
  or if it gives `undefined`, the file is left out and named in `notApplied`.
- **Give `undefined` for a file that this run's provider doesn't have.** The run would fail, and so
  would each later one, because the message is stored. For the same reason, take such parts out of
  the stored messages before you change the provider.
- **Leave the function out with ai 6:** every run with such a message fails there.
- **A file that is no picture needs its `mediaType`.** Google needs the exact one for a picture, too.
- **A file id in the result of a client's tool is always left out.**

### A question that a tool asks the person

**To ask the person a real question from a tool, give the tool no `execute`, and name it in
`questionTools`,** for the normalizer and for the converter:

```ts
import type { AgGiven, AgHostWord } from "@silverprotocol/core";
import { createVercelInput, createVercelNormalizer, type VercelPause, type VercelQuestionTools, type VercelToolOutput } from "@silverprotocol/vercel-ai";

const questionTools: VercelQuestionTools = {
  ask_user: (input) => {
    const question = typeof input === "object" && input !== null && !Array.isArray(input) ? input["question"] : undefined;
    return typeof question === "string" ? { message: question } : undefined; // the model wrote it
  },
};

const newNormalizer = () => createVercelNormalizer({ questionTools }); // one for each run
const converter = createVercelInput({ questionTools });

// `pause`: your stored messages. `given`: what clients sent. `host`: as in the example above.
const answersOf = (pause: VercelPause, given: AgGiven[], host: AgHostWord<VercelToolOutput>) => converter.answers(pause, given, host);
```

When the run stops for such a call, the package sends one `hitl.ask` and lists it in the `asks` of
the paused turn. `answers()` takes the reply as the tool's result: a text as it is, anything else as
JSON. A no reaches the model as a refused call.

- **The question is what your function makes of the call's arguments, and a model wrote those.** It
  can ask for anything, a password too. So check them, or put words of your own around them. The
  package adds no words and sets no limit on their length.
- **With a `schema` it is a form, without one a text.** Tell an answer by its value, not by its title:
  `[removed]` can stand in a title. The form's values and the names of its fields go out as your function
  gives them, so put nothing into them that a client must not have. A form's answer isn't checked against the
  schema: a client can send anything, and the model reads it. Check it before `answers()` if that
  matters.
- **Your function has to give the same question each time.** The converter makes it again from the
  stored call. It can't be `async`. It gets the arguments as JSON has them: a date is a text.
- **An answer counts only for its pause, and once.** The `askId` is made from the call's id, the
  tool's name and the arguments, so an answer to another question finds nothing. The same question
  under the same call id has the same `askId` again. So take a pause out of your store before you use
  an answer to it, as in the example above.
- **If it gives `undefined`, or a schema nested too deep to send, nobody is asked.** The call then stands in `openCalls`, and takes a
  client's result if the tool is in `clientTools`, too. Otherwise end it with `deny`.
- **Give the tool no `needsApproval`:** the SDK then asks for a yes, no question comes, and
  `answers()` refuses the yes.
- **Don't push a `__host_ask__` for the same call.** If one is open when the run stops, the package
  sends no second question, and `answers()` doesn't know yours. If you ask with a `__host_ask__` of
  your own today, nothing changes as long as the tool isn't in `questionTools`.

### A message while the run goes on

**With ai 7.0.154 or later, a run can take in what the user writes while it works:** at its next
step, or as one more step if the model was about to end.

```ts
import { experimental_createSteering, streamText, type LanguageModel, type ModelMessage, type ToolSet } from "ai";
import type { AgEvent, AgMessage } from "@silverprotocol/core";
import { createVercelInput, createVercelNormalizer } from "@silverprotocol/vercel-ai";

function startRun(options: { model: LanguageModel; tools: ToolSet; messages: ModelMessage[] }, send: (event: AgEvent) => void, wasRead: (inputId: string) => void) {
  const input = createVercelInput({ steering: true });
  const steering = experimental_createSteering(); // one for each run
  const inputs = new Map<string, string>(); // a message's id → the input that it came with
  const addMessages = (inputId: string, messages: AgMessage[]) =>
    Promise.all(input.messages(messages).native.map((message, i) => {
      const id = `${inputId}:${i}`;
      inputs.set(id, inputId);
      return steering.steer(message as ModelMessage & { role: "user" }, { id }); // tells whether the run took it
    }));
  const done = (async () => {
    const normalizer = createVercelNormalizer();
    for await (const part of streamText({ ...options, experimental_steering: steering }).fullStream) {
      normalizer.push(part).forEach(send);
      const inputId = part.type === "steering-message" ? inputs.get(part.id) : undefined;
      if (inputId !== undefined) wasRead(inputId);
    }
    normalizer.flush().forEach(send);
  })();
  return { addMessages, done };
}
```

- **`wasRead` is where you tell the sender:** `read: true` in the `input.update` of that input.
- **If `addMessages()` gives `not-delivered`,** the run ended first, or stopped for a question.
  Send the message as the next input, or beside the answers.
- **Store the message yourself,** before the reply of the step in which its part came. Clients get
  it as `ext.vercel.frame` of the kind `steering-message`, which is not part of the stored
  conversation, and the SDK's messages of the run don't hold it.

## Mapping changes

What this package sends in another way than an earlier version did, for the same parts of the SDK and the
same options. The events before and after are in `mapping-changes.json`.

<!-- mapping changes: begin -->
- **1.0.0-rc.38 (1.0), 0.12.40 (0.12): In a failed result of a tool that a tool server or the provider ran, a value goes out no more that its name says to be a secret, such as `password`, `api_key` or `token`: `[removed]` stands for it, also for an ordinary word.** Security notice: SP-2027-01-02-2. No count changes. Events and messages you stored before: they keep the value. Look through the failed results in them before you send them to a client again, and change each password and key that you find.
- **1.0.0-rc.38 (1.0): A known key and a login in a web address go out in no `title` and no `description` of a question's form any more: `[removed]` stands for it. What an answer brings back or is checked by keeps a known key: `const`, `enum`, `default`, `examples` and the names of the fields. A login stays there only in a form of your `questionTools`.** Security notice: SP-2027-01-01-7. No count changes. Events and messages you stored before: a question that you stored keeps its form. Read it with `publicAskSchema()` of `@silverprotocol/core` before you show it again, and change each key and password that you find.
- **1.0.0-rc.38 (1.0), 0.12.40 (0.12): Known keys, and logins in an address, are found in the names of members, too, in a provider's own data and in a failed result of a tool that a tool server or the provider ran. In such a failed result, the signature of a link is found there, too. `[removed]` stands for what was found. So it can stand for a harmless name that looks like a key; its value stays.** Security notice: SP-2027-01-01-12. No count changes. Events and messages you stored before: they keep the name as it was. Look through the names in them before you send them to a client again, and change each key and password that you find.
- **1.0.0-rc.38 (1.0), 0.12.40 (0.12): In a provider's own data and in a failed result of a tool that a tool server or the provider ran, a known key is found in more cases than before: `[removed]` stands for it.** Security notice: SP-2027-01-01-10. No count changes. Events and messages you stored before: they keep what came. Look through such data in them before you send it to a client again, and change each key that you find.
- **1.0.0-rc.38 (1.0): In the `metadata` of a question that your app reports, `[removed]` stands for a known key in an address that stands alone, and for a value under a name such as `api_key` or `token`. The `url` that the person opens stays as it was made.** Security notice: SP-2027-01-01-9. No count changes. Events and messages you stored before: a question that you stored keeps its addresses. Look through them before you show it again, and change each key that you find.
- **1.0.0-rc.37 (1.0), 0.12.39 (0.12): A known key and a login in a web address go out in no words of a question any more, its `message`, its `reason` and what its choices say: `[removed]` stands for it, so a person sees that something stood there. Other words stay letter for letter, also a signed link to a stored file.** Security notice: SP-2027-01-01-7. No count changes. Events and messages you stored before: a question that you stored keeps its words. `openAsks()` cleans what it gives back; clean your own copy with `publicAskText()` of `@silverprotocol/core` before you show it again.
- **1.0.0-rc.37 (1.0): A question for an approval that says that not all details of its call can be shown has no `grantModes`, also with the option of that name: it takes a plain yes or a no.** Security notice: SP-2026-12-30-4. No count changes. Events and messages you stored before: a question that you stored with modes keeps them, and a yes to it names one. To have it without them, end the pause with a stop and let it come again.
- **1.0.0-rc.37 (1.0), 0.12.39 (0.12): A question for an approval says at the end of its `message` that not all details of its call can be shown, also when the SDK's request has other arguments than the card.** Security notice: SP-2027-01-01-3. No count changes. Events and messages you stored before: a question that is still open doesn't say it. Compare the call's `input` in the SDK's own messages with the card before you pass on a yes.
- **1.0.0-rc.37 (1.0), 0.12.39 (0.12): In the address of a source or a citation, `[removed]` stands for a user name and a password, and for a known form of a key. So it does in a title or a file name that is nothing but an address. The rest of it stays letter for letter.** Security notice: SP-2027-01-01-4. No count changes. Events and messages you stored before: they keep the address as it was. Take such parts out before you send them to a client again.
- **1.0.0-rc.37 (1.0), 0.12.35 (0.12): With a tool that the provider runs, a question for an approval says at the end of its `message` when a number in the call may have been rounded.** Security notice: SP-2026-12-31-1. No count changes. Events and messages you stored before: a question that is still open doesn't say it, and the SDK's messages have the rounded number too.
- **1.0.0-rc.37 (1.0), 0.12.35 (0.12): A question for an approval says in more cases than before that not all details of its call can be shown.** Security notice: SP-2026-12-30-4. No count changes. Events and messages you stored before: a question that is still open doesn't say it. Look at the call's `input` in the SDK's own messages before you pass on a yes.
- **1.0.0-rc.37: What a tool returned stands once, as one `data` block in `content`, unless it is a text. Before, it stood in `structuredContent`, and in `content` as JSON text. A text stays as it was, and so does an MCP tool's result that has MCP's own form. An MCP tool for which your app gives `tools()` an `outputSchema` returns a plain value, and that one changes, too. A view that the app names for the tool still has the value in `uiData`, by this package's own choice.** Seen with made-up parts in the form of ai 7.1.21. No option brings the earlier value back. Code that read such a value in `structuredContent` reads `data` of the block. Stored events keep the old form, so read both. In stored events: a `tool.done` with a `structuredContent` and the same value as JSON text in its one block is from an earlier release, unless an MCP server or your app sent both
- **1.0.0-rc.37: A result whose arguments are those of its call, with their members in another order, has no `executedInput`. Before, it had one, as if a person had changed them.** Seen with made-up parts in the form of ai 7.1.21. No option brings the earlier value back. Stored events don't tell which release wrote them.
- **1.0.0-rc.37: When Anthropic's model refuses, `finishReason` is `refusal`. Before, it was `safety_blocked`. OpenAI's refusal stays `safety_blocked`, because the SDK gives no word of its own for it.** Seen with ai 7.1.21 and Anthropic's provider package, with a made-up reply. No option brings the earlier value back. If you count blocked replies by `safety_blocked` alone, count `refusal` too. In stored events: a `turn.done` with `safety_blocked`, whose last message has `rawFinishReason` `refusal` in its `metadata`, comes from an earlier release
- **1.0.0-rc.37: When Anthropic paused a reply that isn't finished, `finishReason` is `pause_turn`. Before, it was `stop`, as for a finished one. A turn that waits for an answer or a result says `paused`, as before.** Seen with ai 7.1.21 and Anthropic's provider package, with a made-up reply. No option brings the earlier value back. To let the model go on, start a run with your stored messages as they are. In stored events: a `turn.done` with `stop`, whose last message has `rawFinishReason` `pause_turn` in its `metadata`, comes from an earlier release
- **1.0.0-rc.37: A question that your app reports after the run's last part leaves the `finishReason` of a reply that was cut short or blocked as it was, such as `token_limit`. Before, it was `paused`.** With `{"hostCompletion":true}`. Seen with made-up events in the form of ai 7.1.21. No option brings the earlier value back. Read the pause from `outcome.type`, not from `finishReason`. Stored events don't tell which release wrote them.
- **1.0.0-rc.33: A question for an approval says at the end of its `message` when its call has arguments that can't be shown. Before, nothing in the question said so.** Seen with made-up arguments in the form of ai 6.0.260 to 7.1.21. No option brings the earlier value back. Show the `message` with each question, and not only the call. Stored events don't tell which release wrote them.
- **1.0.0-rc.33: A run that ended well has no `usage` on `turn.done` if one of its steps reported no count at all. Before, the SDK's total stood there, which counts such a step as 0 and read as the whole. Each step's own counts stand on its `message.end`, as before.** Seen with ai 6.0.260, 7.0.70 and 7.1.21, with a scripted model. No option brings the earlier value back. If a turn has no `usage`, add up those of its messages: that is the least it was. In stored events: a `turn.done` that ended well and has a `usage`, though a message of the model in that turn has none on its `message.end`, comes from an earlier release
- **1.0.0-rc.33: A step broke off, and your app reports the failure with only some counts: a count that it doesn't report is left out. Before, that of the finished steps stood there alone and read as the whole. A reported count below zero counts as none.** Seen with made-up events in the form of ai 7.1.21. No option brings the earlier value back. Report every count that you know. Stored events don't tell which release wrote them.
- **1.0.0-rc.33: A run whose stream ends right after the SDK's own error has the `usage` of its finished steps. Before, it had none. If a step broke off, there still is none.** Seen with ai 6.0.260 and 7.1.21, with a scripted model. No option brings the earlier value back. Stored events don't tell which release wrote them.
- **1.0.0-rc.33: A run that your app stopped with `abort()` and without a reason ends with the reason `cancelled`, as with the other frameworks. Before, the words of the JavaScript runtime stood there. A reason of your own and a time limit go out as before.** Seen with ai 6.0.260 and 7.1.21, with a scripted model. No option brings the earlier value back. If your code compares the reason, compare it with `cancelled`. In stored events: a reason such as `AbortError: This operation was aborted` or `This operation was aborted` comes from an earlier release
- **1.0.0-rc.33: After your app has reported a stop (`__host_cancelled__`), what still comes of that run opens no second turn. Text, thinking and the ends of steps are left out. Of anything else, such as a tool's result, clients get an `ext.vercel.unparsed` with the reason `unplaced` and its name.** Seen with ai 6.0.260 and 7.1.21, with a scripted model; the tool's result is made up, since the SDK gives none after a stop. No option brings the earlier value back. Stored events don't tell which release wrote them.
- **1.0.0-rc.33: A request that the provider refused says in `retriable` whether trying again can help, also behind the SDK's own retries, and in `code` the provider's code, if it is one word. Before, `retriable` was missing with the SDK's default settings, and the code of a refused request always.** Seen with ai 7.1.21 with @ai-sdk/openai 4.0.145, @ai-sdk/anthropic 4.0.129 and @ai-sdk/google 4.0.149, with made-up replies. No option brings the earlier value back. Stored events don't tell which release wrote them.
- **1.0.0-rc.33: A text that a tool returned stands once, in `content`. Before, it stood in `structuredContent` as well. Every other value stays in both, and a view that the app names for the tool still has the text in `uiData`. An MCP tool's result stays as its server sent it.** Seen with ai 6.0.260 and 7.1.21, with a scripted model. No option brings the earlier value back. Code that read a text in `structuredContent` reads it in `content`. In stored events: a `tool.done` whose `structuredContent` is a text comes from an earlier release, unless an MCP tool gave it or your app reported it
<!-- mapping changes: end -->

<!-- compat:begin -->
<!-- generated by scripts/render-compat.mjs — do NOT edit by hand.
     Facts live in package.json#peerDependencies + sdk-surface.json#verified;
     edit those, then re-run `node scripts/render-compat.mjs`. -->
## Upstream compatibility

Supported peer range: `ai` `>=6.0.260 <7 || >=7.0.70 <8` (npm-enforced, optional — this package never imports the SDK).

Wire shapes outside the verified set never crash the normalizer, and the
fixture-drift gate (`scripts/check-fixture-drift.mjs`) turns every newly-appeared
upstream field into a tracked triage disposition rather than an unnoticed drop —
carried losslessly where a carry channel exists (see `sdk-surface.json` for this
facet's per-field dispositions, including its disclosed `silently-dropped` gaps).

| `ai` | verified | with | evidence |
| --- | --- | --- | --- |
| `7.1.21` | 2026-12-29 | 1.0.0-rc.32 | ai 7.1.7 -> 7.1.21 with @ai-sdk/openai 4.0.136 -> 4.0.145, @ai-sdk/mcp 2.0.116 -> 2.0.122, gateway 4.0.169 -> 4.0.181, provider-utils 5.0.93 -> 5.0.99 and provider 4.0.41 -> 4.0.43. The TextStreamPart union gains one member, `reset-step`: the SDK begins a step again, and the package removes the broken message and opens a new one. `finish-step` gains two optional members for tools that go on in the background, `runningToolResults` and `lateToolCallIds`; the package doesn't send them, and its lists name both. The other members are unchanged. At 7.1.21, without a key: the package's own tests, its end-to-end tests with a scripted model, and the replay of the committed cassettes are green. No live capture was made at this version. |
| `7.1.7` | 2026-12-17 | 1.0.0-rc.14 | ai 7.1.4 -> 7.1.7 with @ai-sdk/openai 4.0.133 -> 4.0.136, @ai-sdk/mcp 2.0.113 -> 2.0.116, gateway 4.0.166 -> 4.0.169, provider-utils 5.0.91 -> 5.0.93 and provider 4.0.40 -> 4.0.41; ai, @ai-sdk/openai and @ai-sdk/mcp share one provider-utils and one provider. The TextStreamPart union and each member type are byte-identical to 7.1.4. Runtime: a retryable provider error that the stream reports before the attempt produced any output is now retried through maxRetries (default 2) instead of reaching the stream as an error part; after output, streamRetries and onError apply as before. No new part reaches the facet, but a transient pre-output error that 7.1.4 closed as turn.error is now retried. The generate and stream functions gain type parameters that type providerOptions per model (type-only). @ai-sdk/openai 4.0.136: the finish-reason mapping and usage conversion are unchanged; new video read and video metadata output items stream as the existing tool parts; gpt-6.3-astra joins the model list. @ai-sdk/mcp 2.0.116: tools(), callTool and the isError conversion are unchanged; a server notification without an id now goes to the notification handler instead of the uncaught-error callback. provider 4.0.41 is type-only. Keyless at 7.1.7: typecheck, the facet and e2e suites, replay of every committed vercel cassette, and the packed-package smoke test are green. Live, 2026-12-17: tool-error-gpt6sol (gpt-6-sol) first, then echo-gpt61sol (gpt-6.1-sol), echo-gpt61terra (gpt-6.1-terra), echo-gpt62sol (gpt-6.2-sol) and echo-gpt62astra (gpt-6.2-astra) re-captured green at 7.1.7, each with the event sequence, tool calls and turn close of its 7.1.4 cassette; the MCP tool's isError result still closes tool.done with outcome error. echo-gpt63astra (gpt-6.3-astra), the first vercel capture on that model, captured green: one echo round, then the answer, with no reasoning block. Census: no drops and no new fields. |
| `7.1.4` | 2026-12-11 | 1.0.0-rc.12 | ai 7.1.1 -> 7.1.4 with @ai-sdk/openai 4.0.130 -> 4.0.133, @ai-sdk/mcp 2.0.110 -> 2.0.113, gateway 4.0.163 -> 4.0.166 and provider-utils 5.0.88 -> 5.0.91; provider stays 4.0.40, and ai, @ai-sdk/openai and @ai-sdk/mcp share one provider-utils and one provider. The TextStreamPart union and each member type are byte-identical to 7.1.1. New in ai, none of it on the stream the facet folds: standalone message helpers (summary messages, grouping and splitting message exchanges, mapping tool results, token usage, validating model messages) that streamText does not call; an optional `summary` flag on the ModelMessage schemas, which only validates input; customProvider now looks model ids up as own properties; and the browser chat transport treats one more error message as a disconnect. @ai-sdk/openai 4.0.133 changes only its version string. @ai-sdk/mcp 2.0.113: automatic tool-list pagination now throws on a repeated cursor or past 100 pages; the capture agent lists tools once, without pagination. Keyless at 7.1.4: typecheck, the facet and e2e suites, replay of every committed vercel cassette, and the packed-package smoke test are green. Live, 2026-12-10: tool-error-gpt6sol (gpt-6-sol) first, then echo-gpt61sol (gpt-6.1-sol), echo-gpt61terra (gpt-6.1-terra), echo-gpt62sol (gpt-6.2-sol) and echo-gpt62astra (gpt-6.2-astra) re-captured green at 7.1.4. Each keeps the event sequence, tool calls and turn close of its 7.1.1 cassette, and the MCP tool's isError result still closes tool.done with outcome error. Census: no drops and no new fields. |
| `7.1.1` | 2026-12-08 | 1.0.0-rc.11 | ai 7.0.183 -> 7.1.1 with @ai-sdk/openai 4.0.125 -> 4.0.130, @ai-sdk/mcp 2.0.106 -> 2.0.110, gateway 4.0.156 -> 4.0.163, provider-utils 5.0.85 -> 5.0.88 and provider 4.0.39 -> 4.0.40. The TextStreamPart union and each member type are byte-identical to 7.0.183. From 7.0.187 a stream retry waits with exponential backoff and honours retry headers; streamRetries stays off unless set. @ai-sdk/openai 4.0.126 -> 4.0.130 reworks the provider's model capability catalog (request side, such as logprobs only on non-reasoning requests) and promotes the speech-translation and transcription streams to stable; its finish-reason mapping, usage conversion and providerMetadata are unchanged. From 2.0.109 @ai-sdk/mcp turns an MCP tool result marked isError into an error-text (or error-json) tool output for the model; that changes what the model reads back, not the stream parts the facet folds. Keyless at 7.1.1: typecheck, the facet and e2e suites, replay of every committed vercel cassette, and the packed-package smoke test are green. Live, 2026-12-07: echo-gpt61terra (gpt-6.1-terra), echo-gpt61sol (gpt-6.1-sol), echo-gpt62sol (gpt-6.2-sol) and echo-gpt62astra (gpt-6.2-astra) re-captured green at 7.1.1 with the tool calls and turn closes of their 7.0.183 cassettes; echo-gpt62sol reasoned on the tool round this time, which the facet folds as any reasoning. tool-error-gpt6sol (gpt-6-sol, last captured at 7.0.111) re-captured green: the MCP tool's isError result reaches the stream as the same tool-result part, and the facet's tool.done (outcome error, isError) is unchanged; the run also carries a reasoning block and the stopped-by carry, which postdate its old cassette. Census: no drops and no new fields. |
| `7.0.183` | 2026-11-28 | 1.0.0-rc.9 | ai 7.0.166 -> 7.0.183 with @ai-sdk/openai 4.0.111 -> 4.0.125, @ai-sdk/mcp 2.0.93 -> 2.0.106, gateway 4.0.139 -> 4.0.156, provider-utils 5.0.76 -> 5.0.85 and provider 4.0.37 -> 4.0.39. The TextStreamPart union keeps the same 28 members, and finish-step and LanguageModelUsage are unchanged. The finish part gains an optional stoppedBy (ai 7.0.181: 'model' \| 'stop-condition' \| 'tool-without-execute' \| 'approval', why the step loop ended), which the facet now carries verbatim as ext.vercel.stopped-by {stoppedBy}, right before the turn's close, whatever the close. Runtime: from 7.0.178 ai forwards preliminary on provider-executed tool results, which the facet already reads on every tool result; from 7.0.177 the package ships an agent skill, which pnpm links only when a workspace approves it, and none does. @ai-sdk/openai 4.0.121 adds providerMetadata.openai.inputTransformations, empty in every capture; the facet does not carry it, so a non-empty one is dropped today and a carry is a follow-up. An empty array has no leaf, so the census cannot see it. Live: echo-gpt62sol (gpt-6.2-sol) and echo-gpt62astra (gpt-6.2-astra), the first vercel captures on those models, captured green at 7.0.183; echo-gpt61terra (gpt-6.1-terra) and echo-gpt61sol (gpt-6.1-sol) re-captured green with the event-type sequences of their 7.0.166 cassettes plus the stopped-by carry. Every finish carried stoppedBy 'model'. web-search-gpt61sol kept one provider-executed web_search call in each of three live runs, where its cassette has two, so the 7.0.166 cassette was kept. Census: no drops and no new fields after registering the cache-control response header and the two cache-write retention leaves under usage.raw (input_tokens_details.cache_write_tokens_details, zeros, with no typed home) as drops, and stoppedBy as a transform to its carry. |
| `7.0.166` | 2026-11-09 | 1.0.0-rc.6 | ai 7.0.157 -> 7.0.166 with @ai-sdk/openai 4.0.105 -> 4.0.111, @ai-sdk/mcp 2.0.87 -> 2.0.93, gateway 4.0.130 -> 4.0.139, provider-utils 5.0.71 -> 5.0.76 and provider 4.0.34 -> 4.0.37 (one copy of each in the tree). The TextStreamPart union gains two members, ping (ai 7.0.163; only the Anthropic provider emits it, and only with includePings) and the experimental steering-message part; both ride the facet's tolerant ext.vercel.frame carry. LanguageModelRequestMetadata gains url, a sanitized request origin that only the Chat Completions provider sets; the facet reads only warnings from start-step. The other member declarations, the finish and finish-step parts, LanguageModelUsage, FinishReason and ProviderMetadata are unchanged. Runtime: @ai-sdk/openai 4.0.110 handles Responses refusal deltas, so a refusal now streams as text and the finish maps to content-filter with no rawFinishReason; the facet closes such a turn safety_blocked with the refusal text and no finishReasonRaw (4.0.109 dropped the refusal and finished stop). A fixture leg pins the new shape; the corpus holds no live refusal. ai 7.0.165 sanitizes request URLs before telemetry, and 7.0.166 differs from 7.0.165 only in its gateway dependency. @ai-sdk/mcp adds an input_required retry loop in the 2026-07-28 protocol mode only; the tool-result shape is unchanged. Live: echo-gpt61terra (gpt-6.1-terra), echo-gpt61sol and web-search-gpt61sol (gpt-6.1-sol) captured green at 7.0.166; echo-gpt61terra and echo-gpt61sol keep the event-type sequences of their 7.0.157 cassettes, and web-search-gpt61sol keeps two provider-executed web_search calls and two url citations (of three live runs, the one that kept both calls), with no reasoning block this run. Census: no drops and no new fields. |
| `7.0.157` | 2026-11-03 | 1.0.0-rc.6 | ai 7.0.153 -> 7.0.157 with @ai-sdk/openai 4.0.102 -> 4.0.105, @ai-sdk/mcp 2.0.84 -> 2.0.87, gateway 4.0.126 -> 4.0.130 and provider-utils 5.0.68 -> 5.0.71 (provider stays 4.0.34). The TextStreamPart union and its declarations are unchanged. The d.ts additions are experimental steering (experimental_createSteering, StepResult.experimental_steeringMessages), onStepError on generateText, streamText and ToolLoopAgent, onError and onAbort on ToolLoopAgent, aiVersion on telemetry events, and filterActiveTools graduated from experimental; provider-utils changes only its reasoning-mapping helpers and sandbox types. Runtime: ai 7.0.155 stops validating input messages against the ModelMessage schema, which is on the input side; the step loop is rewritten for steering and, without a steering object, continues and stops on the same conditions as 7.0.153, so the fullStream path is unchanged. @ai-sdk/openai 4.0.104 adds gpt-6.1-terra to the models that accept reasoning effort none and reports an unfinished web search as a tool error; 4.0.105 maps a top-level reasoning option to the closest effort the model supports and sends a providerOptions effort unchanged (the captures set neither). Live: echo-gpt61terra (gpt-6.1-terra), echo-gpt61sol and web-search-gpt61sol (gpt-6.1-sol) captured green at 7.0.157, each with the same event-type sequence as its 7.0.153 cassette; web-search-gpt61sol keeps two provider-executed web_search calls and two url citations on its text block. Census: no drops and no new fields after one transform, finish.totalUsage.raw.input_tokens_details.cache_write_tokens onto usage.cacheWriteTokens (the raw echo of the carried typed counter, which drops when its value is 0); the fresh cassettes are committed. |
| `7.0.153` | 2026-10-26 | 1.0.0-rc.4 | ai 7.0.146 -> 7.0.153 with @ai-sdk/openai 4.0.98 -> 4.0.102, @ai-sdk/mcp 2.0.80 -> 2.0.84, gateway 4.0.119 -> 4.0.126, provider 4.0.31 -> 4.0.34 and provider-utils 5.0.64 -> 5.0.68. The TextStreamPart union is unchanged; FinishReason gains 'interrupted' (the provider stream ended without a completion signal), and the other additions are the experimental streamSpeech API, which the fullStream path does not touch. One runtime change needs facet code: @ai-sdk/openai from 4.0.100 starts every stream (Responses, Chat Completions and Completions) at 'interrupted' until its completion signal lands (4.0.99 and earlier started at 'other'), and ai from 7.0.149 stops its step loop on it, so a stream cut off mid-answer ends finish-step{interrupted}, finish{interrupted}. The facet used to close that as a success turn.done (finishReason unknown, finishReasonRaw interrupted); it now closes turn.abort {reason: interrupted}, as SPEC §8.0 item 17 requires for a native interruption, with each step's usage still on its message.end. The trigger is the provider, not ai: ai 7.0.146 passes 4.0.102's 'interrupted' through as well, and under @ai-sdk/openai 4.0.99 or earlier the same cut-off stream closes turn.done {other}, because the provider gives no interruption signal. The interruption close is pinned by parts captured from 7.0.153 with a stubbed fetch, since a live cut-off cannot be produced on demand. The text-end citations and tool-input-start inputEncoding the facet reads since the 2026-10-25 row arrived in ai 7.0.138 and 7.0.142. Live: echo-gpt61sol and web-search-gpt61sol (gpt-6.1-sol) captured green at 7.0.153 with no drops and no new fields; web-search-gpt61sol keeps two provider-executed web_search calls and two url citations on its text block. |
| `7.0.146` | 2026-10-25 | 1.0.0-rc.3 | The facet now reads ai's text-end `citations` and tool-input-start `inputEncoding` (at ai 7.0.146 / @ai-sdk/openai 4.0.98, the versions of the 2026-10-20 row). A citation whose source is a URL source maps to an AgCitation of kind "url" on text.end.citations (indexFrame "response"; citedText the provider's own, else the block text between its offsets, else ""), which the fold attaches to the text block; every other citation (a document source, a malformed entry) rides ext.vercel.citations {textId, citations} verbatim, and inputEncoding rides ext.vercel.input-encoding {toolCallId, inputEncoding}. A non-streamed provider-executed tool-call now keeps providerExecuted on its synthesized tool.start. Correction to the 2026-10-20 row: on @ai-sdk/openai the raw url_citation/file_citation annotations already rode text-end providerMetadata.openai.annotations verbatim in 4.0.91 and 4.0.98, so OpenAI's citation data was carried; what the facet did not read was the normalized `citations` member. Live: web-search-gpt61sol (gpt-6.1-sol, the new vercelWebSearch capture knob with OpenAI's provider-executed web search) captured green at 7.0.146: two web_search calls, 36 source parts on the frame carry, and one text-end with two url citations that fold onto the text block; enrolled, with no drops and no new fields after registering 27 paths and two drops (providerExecuted repeated on a provider tool's later parts; a raw usage leaf). inputEncoding is unit-tested only: no capture configures a custom tool. |
| `7.0.146` | 2026-10-20 | 1.0.0-rc.3 | ai 7.0.137 -> 7.0.146 with @ai-sdk/openai 4.0.91 -> 4.0.98, @ai-sdk/mcp 2.0.73 -> 2.0.80 and gateway 4.0.110 -> 4.0.119, moving as ONE group (all pin @ai-sdk/provider 4.0.31 / provider-utils 5.0.64). The TextStreamPart union keeps its 26 arms with identical text; its closure grows from 53 to 54 declarations (Citation) and six change: StaticToolCall, StaticToolError, StaticToolResult and StaticToolOutputDenied only gain `-?` on their mapped key (an optional tool no longer adds an undefined member); TextStreamTextEndPart gains `citations?: Array<Citation>` and TextStreamToolInputStartPart gains `inputEncoding?: 'json' \| 'text'`. Runtime changes on the fullStream path: (1) @ai-sdk/openai 4.0.92 sends citations on text-end, turns web-search and file-search results into `source` parts, and moves url_citation/file_citation sources from the annotation's arrival to the flush before finish (skipped when a search already supplied sources); `source` parts keep riding the facet's frame carry, but the facet's text-end and tool-input-start arms do not read the new `citations` and `inputEncoding` members, so a provider that sends them loses them on the wire today (no committed seed exercises either; recorded in the capture backlog); (2) @ai-sdk/openai 4.0.95 marks a custom tool's streamed input with inputEncoding "text" (the delta text is raw in both versions); (3) @ai-sdk/openai 4.0.98 adds timeoutMs/maxOutputLength to the shell tool's input and result; (4) ai re-sorts approved tool calls into the model's call order before executing them (no changelog entry; collect-tool-approvals), which changes only the order in which several approved calls start. The MCP tool result shape is unchanged; the gpt-6 model ids are unchanged. Live: echo-gpt61sol (gpt-6.1-sol) captured green at 7.0.146 with the same event-type sequence as the 7.0.137 golden; the fresh cassette is committed and, regenerated against the real guards, has no drops and no new fields. |
| `7.0.137` | 2026-10-13 | 1.0.0-rc.1 | ai 7.0.130 -> 7.0.137 with @ai-sdk/openai 4.0.86 -> 4.0.91, @ai-sdk/mcp 2.0.69 -> 2.0.73 and gateway 4.0.106 -> 4.0.110, moving as ONE group (all pin @ai-sdk/provider 4.0.26 / provider-utils 5.0.58). TYPED SURFACE UNCHANGED: the TextStreamPart declaration and all 63 declarations it references are identical across the two dist/index.d.ts files; the 47 changed declarations are all off the fullStream path (UI-message stream callbacks, chat and WebSocket chat transports, embeddings, experimental decisions). Runtime changes on the fullStream path, none needing facet code: (1) @ai-sdk/openai 4.0.91 reports a failed or incomplete web search as a tool-error instead of a successful tool-result (the facet's tool-error arm maps it to tool.done with outcome error); (2) ai 7.0.136 stops the chunk and first-chunk output timeouts when the model response ends; (3) ai 7.0.134 and 7.0.137 change resumed UI-message streams, which the facet does not consume. The approval pass was re-driven on 7.0.137 with ai's own mock model (three preliminaries then the final for a prior call, before the first step): unchanged from 7.0.130, one closed block, no resync. A tool-approval-response sent twice for one approval still executes the call twice in streamText's initial pass on 7.0.137, so the second final parks the fold: a host-input edge, recorded in the capture backlog. Live: echo-gpt61sol (gpt-6.1-sol) captured green at 7.0.137 with replay and census green; the committed cassette was kept, and the only coverage paths that differ from it are run-dependent (a performance.toolExecutionMs entry keyed by the call id, and reasoningEncryptedContent because the model reasoned this run). |
| `7.0.130` | 2026-10-07 | 0.12.4 | ai 7.0.111 -> 7.0.130 with @ai-sdk/openai 4.0.72 -> 4.0.86, @ai-sdk/mcp 2.0.55 -> 2.0.69 and gateway 4.0.89 -> 4.0.106, moving as ONE group (all pin @ai-sdk/provider 4.0.24 / provider-utils 5.0.56). TYPED SURFACE UNCHANGED: the TextStreamPart union keeps its 26 arms with every arm and referenced type identical (CallWarning is re-expressed through a one-member CallWarningRegistry that resolves to the same type); exports grow additively. Runtime changes on the fullStream path, none needing facet code: (1) ai 7.0.130 cancels the reader on abort and emits the `abort` part where a provider stream that ended after an abort used to close silently (the facet's abort arm already closes the turn as turn.abort); (2) ai 7.0.129 keeps `raw` when one usage operand is the null usage, so finish.totalUsage.raw appears on single-step runs and on runs with a usage-less step (census-only: mapUsage reads typed counters); (3) @ai-sdk/openai 4.0.74 parses a Responses error frame with a null code into a StreamProviderError, and before any output throws it from doStream as a retryable APICallError; (4) @ai-sdk/openai 4.0.77 defaults function tools to strict:false (request side). The MCP tool result shape is unchanged. Live: echo-gpt61sol (gpt-6.1-sol, id known to the provider since 4.0.82) captured green; the model did not reason on it (0 reasoning tokens). Capture backlog: an aborted stream, a single-step run, a pre-output null-code error. |
| `7.0.111` | 2026-09-23 | 0.6.3 | ai 7.0.100 -> 7.0.111 with @ai-sdk/openai 4.0.66 -> 4.0.72, @ai-sdk/mcp 2.0.49 -> 2.0.55 and gateway 4.0.81 -> 4.0.89, moving as ONE group (all pin @ai-sdk/provider 4.0.17 / provider-utils 5.0.45). TYPED SURFACE BYTE-IDENTICAL across all eleven ai patches: the TextStreamPart union and every type it references; the @ai-sdk/openai Responses language-model source is byte-identical too. Two runtime changes on the fullStream path, both fixture-only because the capture agent sets neither toolChoice nor tool approval. (1) ai 7.0.108 (ccf98e7) changed the toolChoice-violation 'wrong tool' shape: the wrong tool is NO LONGER executed and the run ends in turn.error (carrying finish.totalUsage), so the 0.6.2 shape-B fixture described a runtime that no longer exists; fixture and facet docs updated. (2) ai 7.0.102 (8b92ba9) emits tool-output-denied INSIDE the step for auto-denied approvals; the facet frame-carried it, but SPEC section 8 item 22 routes a frame with an AgJSON home to that home, so it now maps to tool.done{outcome:"denied"}. A denial for a call id this turn never opened resolves exactly like the initial pass's prior-call tool-result / tool-error, as a bare tool.done; KNOWN GAP shared by all three initial-pass arms: a bare tool.done before the first start-step sets the Reducer's needsResync. gpt-6-sol and gpt-6-luna are absent from @ai-sdk/openai's model-id unions; its regex capability classifier treats them like gpt-6-astra, so this stack cannot send them a reasoning effort outside low..max. LIVE at 7.0.111: echo-gpt56 and echo-gpt6astra refreshed; NEW echo-gpt6sol (24 reasoning tokens) and echo-gpt6luna (chose not to reason). No GPT-6 'commentary' phase observed on any leg. Census ZERO drops / ZERO new fields. Facet tests 47 -> 63. |
| `7.0.100` | 2026-09-15 | 0.6.2 | ai 7.0.93->7.0.100 with @ai-sdk/openai 4.0.59->4.0.66, @ai-sdk/mcp 2.0.45->2.0.49 and gateway 4.0.75->4.0.81; the four move as ONE group (all pin @ai-sdk/provider 4.0.14 + provider-utils 5.0.40). Typed streamed surface BYTE-IDENTICAL: the TextStreamPart union and all 26 arms, plus LanguageModelUsage, the Typed/Static/Dynamic ToolCall\|Result\|Error families, StepResultPerformance, LanguageModelResponseMetadata, ProviderMetadata and FinishReason. ONE fullStream behaviour change, ai 7.0.94: streamText now enforces toolChoice 'required'/'tool' by enqueuing an IN-BAND error part carrying a ToolChoiceViolationError and closing the run as finish{finishReason:'error'} with totalUsage populated. It is inert for the capture config (the agent never sets toolChoice, so prepareToolChoice stays at its 'auto' default) but it newly routes runs that used to close turn.done{usage} into the facet's error arm - which DISCARDED finish.totalUsage even though AgTurnError carries an optional usage slot the openai-agents facet already fills. FIX: the error close now forwards the usage through the facet's single existing mapper, so an errored turn reports the tokens it actually burned; absent usage stays absent (no empty object), pinned by two negative controls asserting every non-terminal event stays byte-identical. Fixture coverage added for BOTH enforcement shapes, since they differ on the axis that matters: (A) zero tool calls -> error, finish-step{error}, finish{error,totalUsage} through the error arm; (B) a DIFFERENT tool called -> the step still continues and the turn eventually closes turn.done{finishReason:'stop'}, making it the first shape in this facet where a standalone AgJSON error event precedes message.end on a turn that then succeeds - asserted as a full ordered event list, with tool-result preceding error because the violation is backpressured behind the step's tool execution. Checked and cleared, no action: @ai-sdk/openai 4.0.66's two new hasFunctionCall sites (apply-patch and completed custom tool calls - the e2e agent passes only MCP-derived plain function tools, so neither can fire), createOpenAI's factory return type narrowing to a supertype in an argument position that only ever needed LanguageModel, and convert-to-openai-responses-input's explicitMessageItemType (off for createOpenAI). LIVE at 7.0.100: echo-gpt56 and echo-gpt6astra refreshed - census ZERO drops / ZERO new fields on both. Facet tests 38 -> 47. |
| `7.0.93` | 2026-09-05 | 0.6.1 | ai 7.0.90->7.0.93 with @ai-sdk/openai 4.0.56->4.0.59 and @ai-sdk/mcp 2.0.43->2.0.45 (provider-utils 5.0.36 / provider 4.0.10 unchanged; gateway 4.0.75) - typed streamed surface BYTE-IDENTICAL (TextStreamPart union + 26 members, LanguageModelUsage incl. raw, GeneratedFile, FinishReason, StreamProviderError); every ai d.ts delta is off the fullStream path (streamRetries + onError retry callback - inert when omitted, onAbort callback type, Output.array bounds, ToolLoopAgent callbacks). ONE fullStream-visible runtime delta: @ai-sdk/openai 4.0.57 preserves the complete Responses usage object on finish-step usage.raw, so usage.raw.total_tokens appears (registered + allowlisted: ai computes totalTokens itself as input + output, so the raw provider total is a near-duplicate). @ai-sdk/mcp 2.0.44/2.0.45: tool annotations into toolMetadata, structuredContent-only results synthesized - facet-neutral. gpt-6-astra is in both @ai-sdk/openai model-id unions; the provider's regex capability parser classifies it as a reasoning model (Responses route, no temperature/top_p sent by default, no effort sent) - the capture agent sends none of the rejected parameters. LIVE: echo-gpt56 REFRESHED at 7.0.93 (gpt-5.6-sol) and the FIRST gpt-6-astra seed echo-gpt6astra captured (reasoning item rs_* with no text + 13 reasoning tokens; providerMetadata.openai.reasoningContext 'all_turns' echoed) - census ZERO drops / ZERO new fields beyond the registered raw.total_tokens on both. No facet code change. |
| `7.0.90` | 2026-09-02 | 0.5.4 | ai 7.0.66->7.0.90 with the aligned trio @ai-sdk/openai 4.0.42->4.0.56 + @ai-sdk/mcp 2.0.32->2.0.43 (all on provider-utils 5.0.36 / provider 4.0.10; gateway 4.0.72) - typed streamed surface BYTE-IDENTICAL (TextStreamPart union + all 26 members, LanguageModelUsage, FinishReason, Typed/Static/Dynamic ToolCall\|Result\|Error, ProviderMetadata; provider LanguageModelV4StreamPart family unchanged); the one nested delta is GeneratedFile gaining optional providerMetadata (file/reasoning-file parts, frame-carried). TWO RUNTIME changes on the fullStream path, both empirically reproduced: (1) since 7.0.80 every provider mid-stream `error` payload arrives wrapped in a StreamProviderError Error instance (own type/code/statusCode/isRetryable/data; @ai-sdk/openai emits them for Responses `error` SSE events and response.failed) - the facet now populates AgJSON error.code (from `code`; `type` is deliberately NOT a fallback: on the wire it is the SSE envelope name 'error') and error.retriable (from isRetryable, which the SDK may INFER from statusCode 408/409/429/>=500) on the `error` event and on turn.error in the finish{error} and flush arms; the vercel capture agent projects Error instances to {name,message,...own} before the JSON round-trip so cassettes keep `message` (live==replay); (2) 7.0.70 stops automatic tool execution after finishReason length/content-filter/error/other and 7.0.76 remaps duplicate text/reasoning part ids across steps - facet-neutral (streams keyed per message). @ai-sdk/mcp 2.0.33+ probes `server/discover` (MCP-Protocol-Version 2026-07-28) before `initialize`; against the stateless @modelcontextprotocol/sdk 1.30.0 mock this yields one 400 (-32000 with id:null, which the client's JSON-RPC parser rejects, so it falls through the generic transport-error path and then legacy-inits) + one extra GET 405 - silent today (no onUncaughtError / transport.onerror wired). @ai-sdk/openai 4.0.56 adds Responses `parallel` wrapper expansion (providerMetadata.openai.parallelToolCall; synthesized `${id}_${index}` tool ids) and schema-invalid-known-event -> error signalling; no reasoning-summary/encrypted/compaction changes. LIVE: echo-gpt56/vercel RE-CAPTURED at 7.0.90 (gpt-5.6-sol; provenance had been 7.0.51 since 2026-08-04) - census ZERO drops / ZERO new fields; the 2.0.43 discovery->legacy fallback verified live. Nightly leg 'force ai@7.0.89' green with the coherent 2.0.42/4.0.55 family (run 33564341176, job 100044006021); 7.0.90/4.0.56/2.0.43 are deps-only over it (pu 5.0.36 = undici CVE-2026-13697 patch). 11 facet tests + 3 capture-agent smoke tests added. |
| `7.0.66` | 2026-08-15 | 0.4.4 | ai 7.0.64->7.0.66 with the aligned pu 5.0.27 trio (mcp 2.0.32, @ai-sdk/openai 4.0.42; gateway 4.0.52/provider 4.0.7 transitives - pu pin UNCHANGED across the bump, so no lockstep skew). 7.0.65+7.0.66 crossed the nightly's family-forced leg silently (zero [peer-compat] filings); wire-no-op, full gate suite green. |
| `7.0.64` | 2026-08-13 | 0.4.2 | ai 7.0.58->7.0.64 (six patches) with the aligned pu 5.0.27 trio (mcp 2.0.31, @ai-sdk/openai 4.0.41; gateway 4.0.51/provider 4.0.7 transitives). The whole streak passed the nightly's family-forced leg silently — zero [peer-compat] filings, the lockstep group-force + skew guard working as designed. Wire-no-op; full gate suite green. |
| `7.0.58` | 2026-08-08 | 0.4.1 | peer catch-up #2 of the vercel rapid-patch streak (typescript-sdk#14): ai 7.0.56->7.0.58 with @ai-sdk/mcp 2.0.29 + @ai-sdk/openai 4.0.36 (aligned provider-utils 5.0.25 trio; gateway 4.0.46/provider 4.0.7 transitives). Mirror lockfile rebuilt from fresh resolution (pnpm clean --lockfile — the stale-young-entry policy deadlock: replaced exclusions un-exclude still-young lockfile entries and install rejects at READ; fresh rebuild is the sanctioned path). @google/adk caret pin tightened to exact 1.5.0 after the fresh resolution floated it to the unvetted 1.6.0 minor. Full gate suite green (949 tests incl. corpus replay + fold gates); wire-no-op, no census demands. |
| `7.0.56` | 2026-08-08 | 0.4.1 | peer catch-up (typescript-sdk#12): ai 7.0.51->7.0.56 with @ai-sdk/mcp 2.0.27 + @ai-sdk/openai 4.0.34 — the aligned provider-utils 5.0.23 trio (7.0.52+ against the old mcp 2.0.24/pu 5.0.20 pins installed duplicate unique-symbol-branded Schema copies and broke typecheck in-range, the nightly's [peer-compat] finding). Full gate suite green at the new pins (build/typecheck/949 tests incl. corpus replay + fold gates); wire-no-op — no facet change, no census demands, existing echo-gpt56 cassette replays byte-stable. Lockfile verified single provider-utils resolution (5.0.20 orphans pruned). |
| `7.0.51` | 2026-08-04 | 0.3.9 | 7.0.41→7.0.51 audit: streamed-surface d.ts (TextStreamPart union + UIMessageChunk) byte-identical across the 7.0.44→7.0.51 tarball chain and unchanged since 7.0.34 — the one WIRE change is behavioral, not typed: 7.0.42 (changeset 6de2ec1, runtime-diff confirmed) relaxed the empty-text guard to `text.length > 0 \|\| providerMetadata != null`, so an empty text-delta now reaches consumers when a chunk-level providerMetadata bag is its whole payload. Carried on text.delta's first-class providerMetadata slot (Reducer merges it onto the sealed block), scoped to EMPTY deltas so pre-7.0.42-shaped streams normalize byte-identically — non-empty deltas keep the census's disclosed-drop disposition (5 fixture tests: carry + clean Reducer fold, bare-empty-delta unchanged, 7.0.41-shaped negative control, hostile non-object bag). Companion pins moved in the ai↔@ai-sdk/mcp provider-utils lockstep pairing (the pairing that fixed the e2e CI typecheck). Live re-capture pending — this cohort's capture step. |
| `7.0.41` | 2026-07-29 | 0.3.7 | 7.0.34→7.0.41 verified a UI-message-stream no-op by full d.ts diff of the npm-packed tarballs: UIMessage, every UIMessagePart, the complete UIMessageChunk union and uiMessageChunkSchema byte-identical; the deltas are server-side only (pipe* void→Promise<void>, firstChunkMs timeout config, tool-approval HMAC payload format — signature field stays opaque-string, experimental speech-translation stream — separate modality). Live re-capture echo-gpt56/vercel at ai 7.0.41 + gpt-5.6-sol (explicit snapshot id, de-aliased from floating gpt-5.6): replay + census gates green, zero new fields, zero drops. Facet code untouched; e2e harness ToolSet cast updated for the tightened 7.0.41 tool generics. |
| `7.0.34` | 2026-07-25 | 0.3.6 | FIRST full census triage of the vercel wire (echo-gpt56 enrolled as a CI-standing replay seed under a new VERCEL_SEEDS gate list — enrollment repair): 138 drops / 78 new fields classified into 24 transforms, 55 vercel-scoped allowlist entries and 78 registry paths; the ONE genuine loss exposed — providerMetadata.<provider>.reasoningEncryptedContent, the replay-load-bearing analog of claude's `signature` / adk's `thoughtSignature` — is now carried as reasoning.opaque {kind:'encrypted'} on reasoning-end (provider-agnostic, fixture tests added); replay + census gates green |
| `7.0.34` | 2026-07-22 | 0.3.3 | nightly watchdog flagged ai@7.0.34 (issue #3): e2e-harness-only type skew between ai@7.0.34 and @ai-sdk/mcp@2.0.15 ToolSet — normalizer package unaffected (never imports the SDK); fixed by aligning companion pins (@ai-sdk/mcp 2.0.16, @ai-sdk/openai 4.0.17); live gpt-5.6 tool-loop re-capture at 7.0.34 clean (reasoning parts included, zero ext carries), replay gate green |
| `7.0.31` | 2026-07-22 | 0.3.3 | provider-breadth probe via @ai-sdk/google on day-one gemini-3.6-flash: live streamText tool loop plus thinking-forced run (thinkingConfig.includeThoughts), zero unparsed and zero frame carries, clean two-step reduce — first non-OpenAI provider live-verified through this facet |
| `7.0.31` | 2026-07-20 | 0.3.3 | LIVE conformance capture: echo-gpt56 corpus (gpt-4o-mini via @ai-sdk/openai, official @ai-sdk/mcp Streamable-HTTP client against the harness mock) — landed as a standing replay seed; full two-step tool loop normalized (tool.start/args/assembled/done -> text step -> turn.done), zero unparsed/frame carries; deterministic replay green across the corpus. Census dispositions seeded from the capture (disclosed drops: tool-input-start.toolMetadata.clientName, dynamic flag on input-start) |
| `7.0.26` | 2026-07-20 | 0.3.3 | full drive switch + 20-test fixture suite replaying REAL mock-captured fullStream sequences at ai@7.0.26 (text/reasoning/two-step tool with id correlation, a per-step message model, three error arms, abort ordering, content-filter mapping, forward-compat frame carries) incl. Reducer folds; contract finals empirically verified; live conformance capture pending |
<!-- compat:end -->

Spec: [silverprotocol.io/AgJSON](https://silverprotocol.io/AgJSON) — canonical
in [silverprotocol/AgJSON](https://github.com/silverprotocol/AgJSON); wire
version `1.0.0-rc.11`.
