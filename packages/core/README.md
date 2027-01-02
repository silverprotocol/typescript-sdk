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
  <a href="https://silverprotocol.io/AgJSON"><img src="https://img.shields.io/badge/spec-1.0.0--draft.8-6ee7ff"></a>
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
console.log(AGJSON_VERSION, messages);
```

`ingestAgEvents` validates a list of raw wire objects against `AgEvent` and never throws, whatever an entry holds
(the consumer posture). Unknown fields pass through at every depth. An event it
cannot validate (a newer event type, an unknown enum value, a malformed known
type) is not folded: it rides in place as `{type: "ext.agjson.ignored", seq,
ignoredType, raw}`, which keeps its `seq` slot so the `Reducer` never mistakes it
for a gap. `raw` is for live inspection only; don't persist it. Input that is not
an event at all (not an object, no string `type`, no number `seq`) returns
nothing and goes to the optional `onReject` callback. `Reducer` folds the
validated stream into the normative snapshot; `AGJSON_VERSION` is the wire
version this build implements (`1.0.0-draft.8`).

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

### Stored records and inputs

Messages and memory records you read back from storage, and inputs a client
sends, follow the same forward-compatible posture (AgJSON draft.4 §0.2):

```ts
import { readStoredAgMessages, readStoredAgMemoryRecords, checkAgInput } from "@silverprotocol/core";

const { value: messages, reports } = readStoredAgMessages(rowsFromYourStore);
for (const r of reports) console.warn("unreadable", r.path, r.ignoredType, r.raw);

const checked = checkAgInput(requestBody);
if (!checked.ok) return reply(400, { code: checked.code, path: checked.path }); // "unknown-value" | "malformed" | "major-mismatch"
```

- `readStoredAgMessage(s)` and `readStoredAgMemoryRecords` omit what they
  cannot read and report it: a `content` element that fails at any depth is
  omitted whole, and a record that fails is omitted from its array. Each report
  carries its `path`, the element's `type` when it has one, and the verbatim
  value, so inserting every report back at its index rebuilds the stored
  record. Unknown fields pass through at every depth; nothing is coerced. What
  they return is a view: keep storing and forwarding the record as received,
  never the view. A record carried inside an event keeps the event rule above:
  a `messages.snapshot` with one unknown block is ignored whole, so it cannot
  resync a parked live fold, while the same message read from storage keeps its
  readable blocks.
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
  input comes back with its unknown fields intact.
- `validateHitlAnswer` rejects an answer whose `status` is not a defined one
  (`unknown-status`), so an unrecognized status is never read as a grant.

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
or `Basic`, tokens in a link, and keys in the form of a few large providers. When Node itself
repeats a header or an address, `INVALID_REQUEST_TEXT` takes the place of the whole text.

For an error that you carry as an object, use `publicErrorObject`. It keeps `name`, `message`,
`code`, `type`, `param` and the request id, each run through `publicErrorText`, and a `status`
that is a number. Everything else stays behind, headers and bodies included. With
`{ message: false }` the message stays behind too. `toJsonValueSafe` treats every `Error` in a
value this way. `publicErrorCode` lets a code through only when it is a short name.

**An event nobody can read** is carried whole, so what its own names say is all there is to go
by. `publicNative` returns a copy in which an error is reduced to its message and codes,
a member named for a credential (`authorization`, `apiKey`, `password`, …) is gone, and every
other text went through `publicErrorText`. A secret under any other name, in a form of its own,
stays in it. A link keeps what signs it (`X-Amz-Signature`, `sig`), but loses a parameter named
`token`, also at the end of a longer name, because nothing here tells whether that one signs a
link or a user in. A mark that says where a list goes on, like `page_token` or `$skiptoken`,
stays. Such marks are known by name: a paging parameter with another name that ends in `token`
is removed. For a member,
only a list of names counts and not how its name ends, because it's data that a client may need;
the text of an error is only read. A value that is a `data:` address with a text in it is read
too, also in base64, in the usual forms. What goes beyond a million characters in one event is
left out, and a text in another form is passed on as it is, so don't put keys where a text can
repeat them. A link in content that a package does know, like a tool's result, is sent as it is.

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
links that a person opens to sign in stay as they were made.

What it can't know stays in the text:
- a key without a known form or name, or one cut into pieces: "unknown key 7f3a…";
- a value in an encoding it doesn't read, base64 for example, except after `Basic`;
- the messages of another runtime than Node (Bun, Deno, Workers);
- the few characters of a text that `JSON.parse` repeats when it fails.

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
const shown = publicNative(byName(failed));
```

- `publicValues` decides by the name alone, by the same names as in the text of a failure, and gives `[removed]` for the value.
  `publicNative` decides for some names by the value as well, since a provider's ordinary data uses them for ordinary words, so by
  itself it isn't enough here. It reads everything else: the texts, the links and the names.
- It doesn't know what a value says. So `{ password: "Required" }`, the answer of a form, reads `[removed]` too, and so does an
  ordinary word under `token`. `pwd` stays: there it's the folder that a program works in.
- A list of texts under such a name goes like a text. A number goes only under the name of a password, but for 0 and 1. An object's
  own members are read by their names.
- It's only for what failed. In a result that worked, `token` is often an ordinary word.

## API stability

Symbols tagged `@beta` in the type declarations are outside the 1.x promise:
they may change in a minor release. Two kinds are tagged:

- **In `core`, the producer helpers** for writing a normalizer:
  `StreamAssembler` and its types (`AssemblerCheckpoint`, `SeqlessEvent`, the
  `*Fields` types), `withAtomicPush` with its options and its error pair
  (`NORMALIZER_ERROR_MESSAGE`, `normalizerErrorCode`), the error-text helpers
  (`publicErrorText`, `publicErrorObject`, `publicErrorCode`,
  `publicNative`, `publicNames`, `publicValues`, `publicFile`, `publicData`, `publicAskSchema`, `publicAskAddresses`, `withoutLogins`,
  `INVALID_REQUEST_TEXT`), and the JSON-safety
  helpers with their issue types and markers (`toJsonValue*`, `isJsonValue`,
  `JsonSafeIssue*`, `JSON_SAFE_*`).
- **In the framework packages, an exported type that restates the upstream
  SDK's native shapes.** It follows the package's peer range. Each package's
  own API (its `createXNormalizer()`, the options it takes and its helpers)
  carries the 1.x promise.

## Learn more

- **Spec & docs** — [silverprotocol.io/AgJSON](https://silverprotocol.io/AgJSON)
- **Flagship, examples & discussion** — [github.com/silverprotocol/AgJSON](https://github.com/silverprotocol/AgJSON)
- **This SDK** — [github.com/silverprotocol/typescript-sdk](https://github.com/silverprotocol/typescript-sdk)

## License

MIT
