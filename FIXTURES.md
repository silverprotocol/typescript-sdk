# The cassette corpus — consumer contract

`packages/e2e/corpus/` is a corpus of **real captured agent-framework wire**: for
each `<scenario>/<framework>` pair, a cassette of native events
(`<framework>.native.json`), the golden normalized AgJSON stream produced from it
(`<framework>.agjson.json`), a coverage sidecar (`<framework>.coverage.json`,
harness-internal), and a provenance sidecar (`<framework>.provenance.json` —
which SDK version, model, and date produced the capture, and its `kind`, see
"Invented content"). A scenario that
scripts framework shared state also carries a session-state sidecar
(`<framework>.session-state.json`): the framework's own state, read back after
the run. It is ground truth for the `reduce()` state fold and is never
replayed; the replay gate checks that the fold of the golden equals it, less
the top-level entries spec §8.0 item 28 (b) omits from `state.delta` (a
`temp:` key, a key under either ADK OAuth-flow prefix, a key ADK reserves for
its own components, and an entry that is or holds a credential object). The
sidecar file stays as captured. A scenario that also asks for a cross-session read carries a
cross-session-state sidecar (`<framework>.cross-session-state.json`): the
initial state of two fresh sessions opened after the run, one for the
capture's user (`sameUser`) and one for another user (`otherUser`). It shows
which of the run's writes the framework carries into a later session (ADK
keeps `user:` keys per user and `app:` keys per app) and is never replayed.

Downstream projects may consume these cassettes for testing. This document is
the contract for doing that.

## Invented content

A few cassettes hold a run in which a model searched the web. The pages in such an answer
are other people's, so they are not in this corpus. Their `kind` is `capture-invented`: a
live run gave the shape, the order, the ids, the times and the token counts; the pages, the
links, the queries and the answer are invented, and the `note` says exactly what. They show
how such a stream looks. They are no evidence of what a provider answered, so don't count
them as live captures. The live streams behind them were not kept, so their shape can't be
checked again without a new run. The `kind` of every other captured cassette is `capture`.

An address in the corpus or in a fixture names only a host listed in
`packages/e2e/src/corpus-hosts.json`, or one that belongs to nobody, such as
`rivers.example`.

## Non-normative

**Conformance to AgJSON is defined by [`SPEC.md`](https://github.com/silverprotocol/AgJSON/blob/main/SPEC.md)
and the normative `reduce()` in `@silverprotocol/core` — never by these
cassettes.** The corpus is evidence: samples of what real frameworks emitted on
particular days, under this repository's verification ritual. If a cassette and
the spec ever appear to disagree, the spec wins and the cassette is a bug
report.

Consumers building clients should test **contract-first**: against
`@silverprotocol/core`'s typed `AgEvent` union, `ingestAgEvents()`, and
`reduce()`, plus synthetic spec-valid streams for cases live captures cannot
produce on demand (error arms, aborts, forward-compat unknowns). Use cassettes
as a realism tier on top — not as the test base.

## Stability contract

Cassettes are **re-captured** whenever the ritual demands it (peer SDK bumps,
new model validation, facet changes). Across refreshes:

- **Stable** (safe to assert on): event *types* and their ordering, tool names,
  scenario intent (which tools get called, roughly how many turns), the
  structural shape of the folded `reduce()` result.
- **Incidental** (never assert on): model prose, message/tool-call/response ids,
  token counts and usage numbers, timestamps, per-run metadata.

If your test asserts on the incidental tier, it will break on every refresh for
reasons that have nothing to do with your code.

Usage *numbers* are incidental, but their *meaning* follows the spec version
the goldens were regenerated under. From draft.5 (SDK 0.8.0), every Claude
usage bag's `inputTokens` is cache-inclusive (input + cache read + cache
creation, as on the other frameworks). Claude turn terminals are per-turn
(`cumulative: false`) and carry `costScope: "query"` beside `costUsd`, and
`byModel` entries stay running totals (`cumulative: true`). The 0.8.0 regen
moved every Claude golden inside `usage` only.

### Measuring a stability window

`packages/e2e/src/stability-window.test.ts` measures whether the corpus's
serialized replay held still across a window. It never runs in the gate. With
`STABILITY=record` it writes a baseline: the git ref, and for every native
cassette the hash of its natives and of its replay (the AgEvent stream, the
reference fold, its `toPersistable` storage projection and `needsResync`), on
the recorded path and, for a cassette that records the host-completion marker,
on the marker-less path too. With `STABILITY=check` it replays each baseline
stream's natives, read at the baseline ref, through the current code and fails
on any change, naming the first differing event, and on any stream that parks
on either path. A re-captured cassette is judged by its old natives, and
cassettes added since the baseline are listed, not judged. Record the baseline
at a commit every checkout has (a release commit), since the check reads the
natives there. Inputs (`AgInput`) are out of scope: they have no corpus, and
check-spec-drift gates their kinds.

## Read-only, refreshed only here

Consumers treat cassettes as **read-only**. Refresh happens exclusively through
this repository's capture ritual (live keys, census gates, provenance,
append-only evidence logs). Do not hand-edit a cassette, and do not capture
"compatible" cassettes elsewhere and present them as corpus-equivalent — one
capture discipline is the point.

**Consumption pattern:** pin this repository by commit SHA and fetch the corpus
paths you need (a lockfile-style pin plus a small sync script). Git SHAs are
content-addressed and immutable; refreshing your pin is an explicit, reviewable
change on your side.

## Sealed values of the providers

Some recordings hold values that a provider sealed or signed: OpenAI's encrypted reasoning, the signatures of
Anthropic's thinking, Google's thought signatures. They came from runs on our own accounts, and they are here because
such a value has to travel unchanged.

- **Nothing here needs what is in them.** Our packages carry these values and never open them. Don't try to open one,
  and don't put one into a request of your own.
- **Recordings made since 29 December 2026 hold made-up values in their place,** and so do six older ones of Gemini.
  A made-up value has the length and the letters of the real one, decoded it says that it is made up, and the
  recording's label says so. The other older ones stay as they are.
- **A model wrote the answers in these recordings.** The terms of OpenAI, Anthropic and Google can also bind whoever
  uses what their models wrote, for example to train another model. Read them before you do.
- **To make them up in a new recording,** run this in `packages/e2e` after the last run of the conversation, because a
  second run needs the real values. Name all runs of one conversation together. A test is red for a new recording
  that still holds a real one.

  ```sh
  MAKE_UP="echo-gpt7/openai echo-gpt7-resume/openai" npx vitest run --config ../../vitest.config.ts src/made-up-seals.test.ts
  ```

## Scenario acceptance filter

A scenario joins the corpus only if it is both:

1. **real framework wire** — captured from an actual framework SDK run under
   this repository's ritual (never synthesized, never hand-authored), and
2. **spec-relevant to any AgJSON consumer** — it exercises a flow the wire
   format itself defines (tool loops, MCP-Apps carries, errors, multi-turn…),
   not a convenience specific to one downstream product.

Requests that pass the filter are welcome —
[open an issue](https://github.com/silverprotocol/typescript-sdk/issues).

## Layer B: authored transcripts (narrow exception)

The filter above governs **framework cassettes** (Layer A) and its
never-hand-authored clause stays intact for them. A second, deliberately
narrow tier exists for scenarios that are **structurally uncapturable by any
framework SDK** — flows that originate outside the agent stream (e.g. a
client-iframe gesture re-entering through the MCP-Apps host plane), where the
producing runtime is itself the only honest wire producer.

A Layer-B transcript is **authored from real shapes**, never invented, and is
admitted only under ALL of:

1. **Uncapturable by construction** — the scenario provably cannot appear in
   any framework SDK's server-side stream; if a capture path exists, Layer A
   is the only route.
2. **Per-frame source-map provenance** — the provenance sidecar uses
   `kind: "authored"` and maps EVERY frame to the shipping code path that
   emits that byte shape in production. No source map, no enrollment.
3. **Producer-side refresh ritual** — the authoring project re-authors and
   re-files when its runtime's shapes change; the transcript is read-only
   here, exactly like a cassette. The stable/incidental contract above applies
   unchanged.
4. **Transcript-contract gate** — Layer-B transcripts do NOT ride the
   replay/census/fold machinery (they are host-plane wire, not normalizer
   input). Each enrolls with a dedicated CI gate asserting its declared
   stable set: frame ordering, tool/method names, structural shape, and
   cross-frame correlation *equalities* (the literal values stay incidental).

Precedent: `corpus/text-tool-turn/adk.native.json` shipped hand-authored
(`kind: "fixture"` provenance, openly documented) when no ADK runtime existed
to capture from — this tier formalizes that practice instead of leaving it
exceptional.

## Provider coverage

A framework can run on several model providers and APIs, and their streams differ
in ways that reach the facet: how blocks are numbered, what is signed, which events
exist at all. A facet that has only seen one provider is only known to work with
that one. This table says what the corpus holds. A row without a live seed needs a
sentence in the package's README.

| Package | Provider or API | Live seeds |
| --- | --- | --- |
| `claude-agent-sdk` | Anthropic API | yes |
| | Amazon Bedrock, Google Vertex AI | none |
| `openai-agents` | OpenAI Responses API | yes |
| | OpenAI Chat Completions, the AI SDK adapter (`aisdk()`), a custom `Model` | none: not supported yet, the README says so |
| `google-adk` | Gemini API | yes |
| | Gemini Live API | yes |
| | Gemini through ADK's Interactions route (`useInteractionsApi`) | none; scripted runs in `adk-error` |
| | A remote A2A agent | none; engine-built fixtures (`adk-a2a-relay`, `adk-oracle`) |
| | Vertex AI, and ADK's other model classes | none |
| `vercel-ai` | OpenAI Responses API | yes |
| | OpenAI Chat Completions | yes (`chat-tool-gpt61terra`) |
| | Anthropic, with thinking | yes (`think-tool-haiku55`) |
| | Google Gemini API, with thinking | yes (`think-tool-gemini38`) |
| | Any other AI SDK provider | none |
| `pi` | Anthropic, Google Gemini and OpenAI Responses, each with thinking | yes |
| | OpenAI Chat Completions, and Pi's other providers | none |

A seed for a provider makes the model think, call a tool and answer where the
provider allows it, because ids and signatures repeat or differ across those steps.

## Host-completion marker (optional last line)

Some frameworks write no in-band "the run finished" event (adk-js: "the
workflow's output is the last output on the stream"), so only the host knows a
run ended normally. A capture MAY therefore end with ONE recorded line:

```json
{ "type": "__host_complete__" }
```

- It is written only after the framework run returned normally, never after
  a cancel, an abort signal or a thrown error. The capture harness writes it on
  every `adk` capture (`capture-cli.ts` sets `CaptureDeps.hostCompletion`),
  because adk-js has no in-band run terminal.
- It is harness data, not framework wire. `replay.ts` (`splitHostCompleteMarker`)
  splits it off before the census runs, and reports `hostCompleted`. Only the
  LAST element counts, and only with no other key.
- Feeding it to a normalizer is that facet's own opt-in (AgJSON draft.4 §8.0
  host obligation 4: a host SHOULD feed a clean-completion event after a normal
  return). The google-adk facet opts in with `createAdkNormalizer({
  hostCompletion: true })`; replay and capture both feed it the marker after the
  natives. Every ADK golden replays byte-identically with or without the marker,
  because the facet's stashed close lands at the same seq
  (`adk-pause.test.ts`). A completed Workflow run is the case that differs:
  without the marker it flushes `turn.abort`, with it it closes success from
  `push()` (`corpus/workflow-complete-gemini38`).

If you replay cassettes yourself, strip a trailing marker line the same way
unless your normalizer is constructed to consume it.

## Engine-built fixtures (not corpus)

### What a recording's label says

Every folder under `packages/e2e/fixtures/` has a `provenance.json`, so nobody
takes a scripted run for a real one. Its `recordings` is a list; each recording
in the folder is in exactly one entry:

| Member | What it says |
| --- | --- |
| `files` | The recordings, by name. `*` stands for any text. Every file in the folder and its subfolders is a recording, except the label itself, `HASHES.txt`, scripts (`.mjs`), expected results (`expected.json`, `.oracle.json`) and thrown errors (`.sidecar.json`). |
| `filesHash` | The hash of those recordings. A rewritten recording needs its label checked again. |
| `kind` | `scripted`: the real framework ran, but a script answered in the model's place. `live`: a real model answered. `unknown`: nobody can say; `note` says what is missing. |
| `framework`, `frameworkVersion` | The version that wrote the file. A kept folder such as `adk-error-2.5.0` can hold files that an earlier version wrote: they were still right at the version in its name. |
| `model` | The model of a live run; `null` for a scripted one. |
| `date` | The day of the recording (UTC), or the day it was committed if nobody wrote the first one down. |
| `script` | The scripts that made it, each with its hash on that day, and whether they have changed since. `null` for a live run, or if `note` says where the script is. |
| `knownFaults` | Where the file differs from what the framework sent, or from what its name says. |

Hashes are the first 16 hex digits of a SHA-256. `provenance.test.ts` checks all
of it and prints the hash to write. If you change a script, run it again and label
the new recordings, or keep the old ones and set `changedSince` to `true`. A
scripted recording never goes into `corpus/`.

`packages/e2e/fixtures/adk-error/` holds ADK runs that meet in-band errors,
built by the REAL `@google/adk` engine: its runners (LoopAgent, ParallelAgent,
SequentialAgent, a Workflow with parallel nodes or a node retry, NodeTool) and
its own Gemini model class with the genai transport replaced (no key, no
network). A streaming call's chunks go through ADK's real SSE aggregator, so
the error events, and the aggregate that repeats one as a stream closes, are
the engine's own. The runs cover:
- a response-level block that carries a finish message, with usage on the
  finish chunk, with usage on a later chunk, after streamed text with no
  usage, and in progressive SSE;
- a first call blocked with no usage and no text, then a second call that
  streams text and ends on the same block;
- the same block met twice, by a LoopAgent and by a retried Workflow node;
- a ParallelAgent with one or two erroring branches, and a Workflow with two
  parallel nodes of which one is blocked, each in both arrival orders (the
  sibling completes in both);
- a rate-limit error, then a sub-agent that pauses on a credential request or
  on a request-input call;
- a node tool whose node meets a rate-limit error, then succeeds on retry;
- a SequentialAgent whose first sub-agent meets a rate-limit error while the
  second, or the second and third, answer; and a lone rate-limit error that
  ends the run;
- a Workflow node whose blocked call is not recovered, so the run throws;
- a credential pause at which the agent stops (SSE; at 2.6.0 a content-less
  usage report followed the pause, and at 2.5.0 the model then ran again and met
  a rate-limit error);
- a confirmation pause in a non-last sub-agent, then a failed status on the
  next sub-agent's Interactions-route call;
- a credential tool's call, then a rate-limit error that the same step's model
  stream yields: ADK yields only the error (SSE; at 2.6.0 the tool ran and the
  signalled pause stood before the error, and at 2.5.0 a further model round
  followed);
- a credential call followed, in the same step, by a call whose before-tool
  callback throws: ADK never emits the credential request, so no ask reaches
  the wire and no pause is signalled, and the error ends the agent's run (at
  2.5.0 the model ran again);
- a credential pause in a first sub-agent, then a rate-limit error in the
  second;
- a request-input call whose pause is never signalled (a later call's
  before-tool callback throws before the skip-summarization event), so the
  error ends the agent's run. At 2.5.0 that error did not end the invocation:
  the model ran again and met a rate-limit error, which did. Before 2.6.0, no
  other engine path was found in which an error precedes the pause end;
- a Workflow whose dynamic entry runs one agent twice concurrently, with no
  sub-branch, each run ending on the same response-level block; the run
  then throws, so the sidecar holds the thrown error;
- a LoopAgent of two iterations over ADK's built-in Chrome model, each
  iteration ending on an in-band error that completes the turn;
- a LoopAgent of two iterations over ADK's Interactions route, each
  interaction ending failed, with an error that completes the turn;
- relays: ADK's `RemoteA2AAgent` relaying a remote ADK app served through
  ADK's own `A2AAgentExecutor` (the remote runs in the local run's streaming
  mode). A LoopAgent of two iterations whose sub-agents are the relay
  followed by an agent that replies in each iteration (the relay's second
  send forwards that reply), each remote run ending on the same
  response-level block with no streamed text, once with usage and once
  without; a remote call that streams text and then ends on a block; and one
  whose finish rides its text chunk. Without the replying agent the loop's
  second send carries no parts, and the remote fails before its model runs,
  so that tree cannot yield two blocked remote runs.

A host-terminal event after a credential pause needs no run of its own: feed
it after `adk-pause/plain-credential` (default mode) or
`adk-pause/after-pause-sse-credential` (SSE).

Each run is written in the default mode (`<leg>.none`) and in SSE
(`<leg>.sse`), except legs that exist in one mode only. A missing `.none` is
the default mode's behaviour, not an omission:
- `block-usage-on-finish`, `block-usage-later`, `text-then-block-no-usage` and
  `bare-block-then-streamed-block` pin the aggregate that repeats an error as a
  stream closes, which the default mode never yields;
- `credential-pause-usage-report-then-429` and
  `credential-pause-stream-throw-then-rerun` are about what SSE yields when a
  pausing step's stream closes or throws. Their names, and the `-then-rerun` and
  `-then-429` of the two `-tool-throw-` legs, say what followed at 2.5.0; from
  2.6.0 the run ends first, and from 2.7.0 no usage report follows the pause;
- in `parallel-workflow-one-block-a-first`, the failing node's only
  default-mode event also ends it, so no sibling can finish after it;
- `block-usage-on-finish.progressive` is SSE with ADK's progressive streaming
  on;
- `interactions-loop-failed-each-iteration` exists in SSE only: in the default
  mode ADK maps a failed interaction to an error that does not complete the
  turn.

In the default mode a
blocked candidate is returned without its content, as the API withholds
blocked content. A run that throws from `runAsync` (a Workflow node that
fails for good) has a `<leg>.<mode>.sidecar.json` next to its natives, holding
the thrown error's `name` and `message`, which a host feeds as the
host-terminal event. They are regenerated only by
`GEN_ADK_ERROR=1 … adk-error-fixtures.gen.test.ts`, which checks each run's
error events, pauses and arrival order before it writes;
`GEN_ADK_ERROR_LEGS=<name,…>` (exact leg names) writes only those legs and
keeps every other fixture's bytes. A relay run's natives pass the same relay
reduction as the oracle set (`adk-relay-reduce.ts`: `a2a:request` keeps no
member; the task and context ids stay) before they are written.

The runs are generated at the `@google/adk` version that `packages/e2e` pins
(2.7.0). With ADK's random ids and timestamps masked, nineteen differ from their
2.6.0 streams, which `packages/e2e/fixtures/adk-error-2.6.0/` keeps byte for byte
(`HASHES.txt`). Three engine changes account for them: a rate limit's code is
`UNKNOWN_ERROR`, where it was `429`, once the generator throws the client's own
`ApiError` as it now does; in SSE a step's usage rides its function
call, where a content-less report followed the tool's response; and in SSE,
with progressive streaming off, a stream that throws after a function call yields
neither the call nor the tool's response. `adk-engine-2.6.0.test.ts` checks the bytes and pins the changes;
`in-band-errors.test.ts` folds both versions.

Nine runs differ between 2.5.0 and 2.6.0, for two engine reasons: from 2.6.0 an agent stops at
its own signalled pause, where a content-less usage report closing the pausing
step made 2.5.0 run the model again; and an in-band error that ends a step with
tool calls ends the agent's run, where 2.5.0 ran a further model step.
`packages/e2e/fixtures/adk-error-2.5.0/` keeps those nine as the generator
wrote them at 2.5.0, byte for byte (`HASHES.txt`); `in-band-errors.test.ts`
folds them against their 2.5.0 expectations too, and
`adk-engine-2.5.0.test.ts` checks the bytes and pins both engine changes.

`packages/e2e/fixtures/adk-pause/` holds ADK pause/completion streams built by
the REAL `@google/adk` engine with a stub model (no key, no network), plus two
truncations cut from a complete run. They exercise engine-produced shapes a
benign live capture cannot reliably reach (confirmation, credential and
request-input pauses, workflow pause/resume, truncation). They are NOT corpus
cassettes: they fail the acceptance filter's "real framework wire" test
because the model is a stub. They are regenerated only by
`GEN_ADK_PAUSE=1 … adk-pause-fixtures.gen.test.ts` and gated by
`adk-pause.test.ts` against AgJSON draft.4 §10 item 25. Two of them,
`sequential-two-answers` and `after-agent-callback-content`, are the two
fixtures item 25 names for a run that continues after a final response (a
SequentialAgent of two answering sub-agents; an agent whose after-agent
callback appends content after its final response), cited by its
`content-after-final` conformance leg. One more,
`plain-credential-authuri`, is an OAuth2 credential request whose auth URI
the engine itself generates (carrying `state`, `nonce` and a PKCE challenge),
with every credential member seeded by a `SEED_` placeholder. It has its own
gate, `GEN_ADK_AUTH_URI=1`, so regenerating it never rewrites the others.
Two runs, `after-pause-usage-tail` and `after-pause-sse-credential`, differ at
2.6.0: the pausing agent stops at its pause, so neither invocation outlives it.
`packages/e2e/fixtures/adk-pause-2.5.0/` keeps their 2.5.0 streams, byte for
byte (`HASHES.txt`); `adk-pause.test.ts` folds those for the outlived-pause
cases and pins the shape since 2.6.0. `after-pause-sse-credential` changed again
at 2.7.0, where no usage report follows the pause;
`packages/e2e/fixtures/adk-pause-2.6.0/` keeps its 2.6.0 stream.

`packages/e2e/fixtures/adk-p124/` holds the engine-built vectors of AgJSON
§8.0 item 26's pause signal when a second agent runs after the pausing one:
seven shapes, two instances each (`<shape>.<1|2>.native.json`), built by the
REAL `@google/adk` 2.3.0 engine with stub models (no key, no network). Each
shape is a SequentialAgent whose first sub-agent raises an ask and whose second
answers: `seq-credential`, `seq-confirmation` and `seq-request-input` are
ADK's own stream; each `-strip` variant runs the same with a host plugin whose
`onEventCallback` clears the pause-end members from the event the runner
yields and stores; `sse-seq-credential-strip` is the credential shape under
SSE through ADK's own Gemini class with its transport stubbed, with the same
plugin. Like `adk-pause/` they are not corpus cassettes (the model is a stub).
They are regenerated only by `GEN_ADK_P124=1 … adk-p124-fixtures.gen.test.ts`
and gated by `adk-p124.test.ts`. The runs are not byte-reproducible (event
ids, UUIDs and timestamps change per run), so the test reads content, not
bytes. `sse-seq-credential-strip` is regenerated at 2.7.0, where the pausing
agent has no final of its own after the ask, so the run closes as the other
`-strip` runs do. `packages/e2e/fixtures/adk-p124-2.6.0/` and `adk-p124-2.5.0/`
keep its earlier instances, whose finals signal the pause; `adk-p124.test.ts`
folds all three. Not producible at the pin: a MODEL-emitted `adk_request_input` on an
agent without `requestInputTool`, which ADK answers at once with a
tool-not-found error response, so no ask stays pending. The only
credential-like string is the fake header name `X-Key`, as in `adk-pause/`.

`packages/e2e/fixtures/adk-abort/` holds ADK runs that a host aborts
mid-run, built by the REAL `@google/adk` 2.3.0 `InMemoryRunner` and
`LlmAgent` with a scripted stub model (no key, no network). The host fires
`runAsync`'s `abortSignal` and keeps reading. From 2.3.0 the runner then yields
a closing event with `errorCode: "INVOCATION_ABORTED"`, which answers each
call left unanswered with a `functionResponse` `{error}`. The shapes:
- `a-text`: abort while the model streams text (no call is open);
- `b-one-call`, `b-two-calls`: abort while one tool call, or two calls from
  one model event, run;
- `c-ask-pending`: abort once a confirmation ask reaches the host;
- `c-after-pause`: abort once the pause-end event reaches the host;
- `c-control`: the same confirmation run with no abort.

Each shape is recorded in both streaming modes, twice:
`<shape>.<none|sse>.<1|2>.native.json` holds every event `runAsync` yielded,
as a bare array. `capture.mjs` is the script that recorded them; it also
writes the events the session stored, which these fixtures leave out.
`HASHES.txt` lists each fixture's hash beside the recording it came from.
Run against the version `packages/e2e` pins, the script yields the same
natives apart from run ids and timestamps. No generator gate rewrites these
files.

`packages/e2e/fixtures/vercel-signed/streams.json` holds four LIVE tool loops
through the AI SDK (2026-12-25): `@ai-sdk/anthropic` 3.0.150 and 4.0.128 with
`claude-haiku-4-5` and extended thinking, and `@ai-sdk/google` 3.0.156 and 4.0.149
with `gemini-3.8-flash`, on `ai` 6.0.353 and 7.1.7. They are `fullStream` parts,
trimmed: signatures are replaced by `SIGNED-…` markers and ids by short ones, one
for one; `performance`, request, response headers and the finish step's provider
metadata are removed. Block ids are untouched, because their repeats are the point.
`vercel-block-ids.test.ts` and `vercel-signed.test.ts` gate them.
`packages/e2e/fixtures/vercel-approval/` holds AI SDK runs that wait for a
person's approval, and the runs that answer them: the REAL `streamText` with
`@ai-sdk/openai`, whose `fetch` returns a written Responses stream (no key, no
network). One file per `ai` version: 6.0.0, 6.0.353, 7.0.130 and 7.1.7; 7.1.20
gives the same parts as 7.1.7. Each file maps a case name to its `fullStream`
parts. Ids are fixed; `performance`, response headers and the request body are
removed. `<case>.approve`, `.mixed` and `.deny` are the answering runs. A case a
version can't produce is absent: ai 6 has no approval policy or signature, and
6.0.0 reports no approval for a tool the provider runs.
`vercel-approval.test.ts` gates them.

`packages/e2e/fixtures/vercel-mcp-view/` holds AI SDK runs with an MCP tool that has a
view (MCP Apps): the REAL `streamText` and the REAL MCP client against a real MCP
server on the same machine, with a scripted model. The server names the view on the
tool, on the result, on both or nowhere. `performance`, request and response are removed.
`vercel-mcp-view-fixtures.gen.test.ts` writes them, compares them with a new run and
gates them.

`packages/e2e/fixtures/adk-a2a-relay/` holds a remote A2A peer's stream as
`@google/adk` relays it: the REAL `RemoteA2AAgent`, run by an `InMemoryRunner`,
with a stub A2A `client` that streams the peer's chunks (no model, no key, no
network). Most streams start with a task and an artifact chunk `"Hel"` that is
not the artifact's last, and end with the final status and its message
`"Done."`; `capture.mjs` lists every stream's chunks. The streams carry:
- `user-other`: a Message with role `user` and text `"Hello"`;
- `user-same`: a Message with role `user` and text `"Hel"`;
- `agent-same`: a Message with role `agent` and text `"Hel"`;
- `user-empty`: a Message with role `user` and no parts (`parts: []`), for
  which ADK yields an event with no `content`;
- `user-more`: `user-same`, then `"lo"` appended to the artifact (not its
  last); ADK's aggregate `"Hello"` spans the Message;
- `agent-more`, `agent-newtext`, `agent-otherart`: `agent-same`, then one more
  artifact chunk before the final status: `"lo"` appended to the same artifact
  (not its last), `"Bye"` replacing it (its last), or `"Bye"` in a second
  artifact (its last). ADK's aggregate of the first artifact spans the
  Message in the first, is absent in the second, and follows the second
  artifact's own event in the third;
- `agent-replace`: `agent-same`, then `"Bye"` replacing the first artifact
  (not its last);
- `agent-reseed`: `agent-same`, then `"X"` replacing the first artifact (not
  its last) and `"HelX!"` replacing it again as its last chunk; ADK yields no
  aggregate of it;
- `agent-newart`: `agent-same`, then `"Bye"` replacing the first artifact (its
  last), then a second artifact, `art-3`, streamed as `"X"` and replaced by
  `"Xy"` (its last);
- `agent-empty`: a Message with role `agent` and no parts, for which ADK
  yields an event with no `content`;
- `agent-same-parallel`: `agent-same`, with the `RemoteA2AAgent` the only
  sub-agent of a `ParallelAgent`: the peer's events carry the sub-agent's
  branch, and ADK's aggregate carries none;
- `agent-twoart`: after the first artifact chunk, a chunk `"Sky"` of a second
  artifact (neither the last), then a Message with role `agent` and text
  `"HelSky"`; ADK yields an aggregate of each artifact before the final
  status;
- `agent-task`, `agent-task-diverge`: a Task in place of the Message, restating
  the first artifact as `"Hel"`, then an appended chunk `"lo"` and a Task
  restating it as `"Hello"`; or the appended chunk `"lo"` and then one Task
  restating it as `"Help me"`, which shares only the first chunk's text. ADK
  yields an event for each Task with its restated text;
- `agent-message-task`: `agent-same`, then a Task restating the first
  artifact as `"Hel"`: the streamed text, then the Message, then the Task;
- the streams that `capture.mjs` builds per peer, each with its own task and
  context ids: two restatements `"Hello"` after `"Hel"` (`agent-task-twice`,
  `agent-message-task-hello`, `agent-message-twice`); a Message restating the
  artifact after its last chunk appended `"lo"` or replaced it with `"Bye"`
  (`agent-after-append-last`, `agent-after-replace-last`); a working status
  with a message between chunks (`agent-status-between`); an agent Message
  with other text (`agent-othertext`); a second artifact's last chunk and no
  Message (`otherart-nomsg`); a final status with no message
  (`agent-same-nofinal`); a chunk marked `adk_partial`, appending or replacing
  (`agent-adkpartial`, `agent-adkpartial-replace`); a
  last chunk replacing the artifact after a user Message (`user-replace-last`);
  a chunk or a user Message beside the agent Message under a `ParallelAgent`
  (`agent-more-parallel`, `agent-replace-parallel`, `user-agent-parallel`); two
  remote agents in a `SequentialAgent`, the first ending with a final status
  that has no message (`two-agents-same`, `two-agents-prefix`); two
  same-named remote agents in two `ParallelAgent` branches with equal task and
  artifact ids (`twin-parallel`), where the second branch also streams working
  statuses (`twin-order`); a user Message before two replacing chunks
  (`user-replace-twice`) or after a working status (`status-user-final`); an
  agent Message followed by an appended chunk (`message-tail-append`,
  `message-tail-append-last`, `message-same-append-last`); Tasks restating the
  artifact with a working status message (`task-status-twice`,
  `task-status-append`); restating Messages ending with a final status that has
  no message (`end-of-kept`); chunks marked `adk_partial`, appended before a
  last chunk or replacing after a Message (`marked-append`,
  `marked-replace-unequal`); a working status after a Message
  (`status-after-message`); a chunk carrying a data or file part beside
  its text, with or without an agent Message (`data-part`, `data-part-nomsg`,
  `file-part`, `file-part-nomsg`); chunks that ADK aggregates across a
  restart after a Message, across a Task, and in two artifacts at once
  (`restart-after-message`, `task-clears-aggregation`,
  `two-artifacts-same-text`); Tasks, working statuses and Messages beside
  ADK's aggregation, two artifacts restated by Tasks or replaced after a
  Message, and a chunk whose event-level metadata carries
  `adk_custom_metadata` (`task-status-then-message`, `two-artifact-tasks`,
  `two-artifact-message-replace`, `custom-metadata-chunk`,
  `task-status-final-twice`, `task-append-replace-last`,
  `file-part-append-marked`, `status-between-final`,
  `status-last-other-replace`, `status-task-grown`, `status-two-tasks`); a
  chunk carrying a thought part, citation metadata, or an
  `adk_custom_metadata` key that starts `a2a:` (`thought-chunk`,
  `citation-chunk`, `custom-metadata-relay-prefix`); a chunk with a file part
  that is its artifact's last or is followed by a final status, then an
  appended chunk and a Message (`file-last-then-append`,
  `file-final-then-append`); chunks of two task ids on one artifact id
  (`two-tasks-one-artifact`, `two-tasks-equal-text`, `two-tasks-append-last`);
  a replacing last chunk after a Message, a Message between two last chunks,
  and a replacing chunk before a Message (`replace-last-after-message`,
  `replace-last-message-append-last`, `replace-then-message`); a Task, with or
  without `adk_partial` in its metadata, before an appended chunk and a
  Message (`marked-task`, `task-then-append-message`); and two remote agents
  in a `SequentialAgent` with equal task, context and artifact ids
  (`two-agents-same-ids`);
- `no-message`: no Message (the control).

Each stream is recorded at `@google/adk` 2.4.0 and at 2.5.0:
`<stream>.<version>.native.json` holds every event `runAsync` yielded, as a
bare array. Between the two versions the yielded events differ only in run ids,
invocation ids, timestamps and the generated request and session ids, except
for one member: the relayed `user` Message is authored `"user"` at 2.4.0 and by
the peer agent (`"remote_helper"`) at 2.5.0 (`dist/esm/a2a/event_converter_utils.js`
:72 at 2.4.0, :77 at 2.5.0). `capture.mjs` is the script that recorded them
(`node capture.mjs <dir where @google/adk is installed> <out dir>`);
`HASHES.txt` lists each fixture's hash beside its recording, and
`adk-a2a-relay.test.ts` checks every fixture and `capture.mjs` against it. No
generator gate rewrites these files.

`packages/e2e/fixtures/claude-stop/` holds live Claude Agent SDK runs that a
host stops mid-turn. `@anthropic-ai/claude-agent-sdk` ran `claude-haiku-5-5`
with partial messages on: 0.3.319 (CLI 2.1.319) for `tool`, and 0.3.348 (CLI
2.1.348) for `text`, `thinking` and `subagent`, re-recorded on 2026-12-17 with
the same prompts and triggers. From 0.3.348 the top-level stream's
`content_block_stop`, `message_delta` and `message_stop` arrive before the
interrupt notice; in the `subagent` run the same three frames arrive after the
subagent's interrupt notice and before the top-level one. One of the three 0.3.348 `subagent` runs did not stop: the main turn
finished before the subagent's first frame, so it is not used. The claude capture agent's
`interruptOn` option called `Query.interrupt()` once, at the first frame that
matched its trigger, and then kept reading until the stream ended. The runs:
- `text`: the first text delta of a long story (`interruptOn: "text_delta"`);
- `thinking`: the first thinking delta of a long reasoning prompt, with
  thinking summarized (`"thinking_delta"`);
- `tool`: the assistant frame that calls Bash for `sleep 8`, with only the
  Bash tool enabled and allowed (`"tool_use"`);
- `subagent`: the first frame of a foreground subagent (`background: false`)
  that the prompt asks for a long story (`"subagent_frame"`). The CLI ran the
  Agent call in the background anyway.

Each file is a bare array of every frame the SDK yielded, scrubbed by the
capture redaction before it was written. Every run ends with an
`error_during_execution` result (`is_error: true`) whose `terminal_reason` is
`aborted_tools` for `tool` and `aborted_streaming` for the other three. The
CLI then exits 1, and the capture agent reads that exit as the end of a
stopped run. `HASHES.txt` lists each fixture's hash beside its recording. The
runs are live and not byte-reproducible. No generator gate rewrites these
files.

`packages/e2e/fixtures/adk-resume/` holds live ADK runs that pause on a tool
call and are resumed by a second `runAsync` on the same session.
`@google/adk` 2.4.0 with `@google/genai` 2.32.0 ran `gemini-3.8-flash` through
an `InMemoryRunner` on Node v25.6.1, on 2026-11-09. Each run is two files, one
per invoke: `<name>.invoke1.native.json` is the invoke that pauses, and
`<name>.invoke2.native.json` is the invoke whose new message is the host's
`functionResponse` to the pause. Each event was JSON round-tripped before it
was written. The runs:
- `credential-resume`: an `LlmAgent` with one tool, `read_mail`, that requests
  an API-key credential (an `apiKey` scheme in the header `X-Key`, credential
  key `mail-key`) and returns an interim `{"status":"pending auth"}` result.
  The host answers the `adk_request_credential` call with the placeholder key
  `SEED_api_key_value`, and the resumed tool returns its real result. The tool
  call therefore has two results, one in each invoke.
- `confirmation-resume`: an `LlmAgent` with one tool, `delete_file`, that
  requires confirmation. The host answers the `adk_request_confirmation` call
  with `{"confirmed": true}`, and the resumed tool returns its result.

In both runs the first event of the second invoke is an agent-authored
`functionResponse` that carries the first invoke's tool-call id; the runner
does not yield the host's own message. No value from the environment reaches
any file, and no yielded event carries the placeholder key. `HASHES.txt` lists
each fixture's hash beside its recording. The runs are live and not
byte-reproducible. No generator gate rewrites these files. `adk-pause.test.ts`
gates them against AgJSON §10 item 47.

**ADK's Interactions route, live.** `packages/e2e/fixtures/adk-interactions-live/` holds four
LIVE runs with `useInteractionsApi`, on ADK 1.4.0 and 2.7.0, with streaming (`-sse`) and
without (`-none`). The model asks for one call of a counting tool; with streaming, ADK runs
the tool three times for it. `events` are ADK's events, `raw` Google's answers beside them.
Ids are numbered, signatures replaced, headers removed. Gated by
`adk-interactions-live.test.ts`.

**ADK runs on paths that no other recording reaches.** `packages/e2e/fixtures/adk-paths/`
holds runs of the REAL `@google/adk` engine with a scripted model (no key, no network
beyond a tool server on the same machine): a server that stops after a person's yes, once
with the app's result for the call and once without (`restart-*`); a tool result with
embedded resources (`embedded-resource`); and a reply that ends at its token limit without
content, streamed and not (`empty-reply.*`). In a `restart-*` pair, `.invoke2` begins with
the entry that `createAdkInput().answers()` reports, as an app gives it to the normalizer
before ADK's events. They are regenerated only by
`GEN_ADK_PATHS=1 … adk-paths-fixtures.gen.test.ts`; the header of that file says what a
client should see for each. Gated by `adk-paths.test.ts`.

**ADK live sessions in which a tool asks a person.**
`packages/e2e/fixtures/adk-live-pause/` holds runs of the REAL `@google/adk` engine's
`runLive()` over a scripted connection (no key, no network, no live model): a tool that
needs an approval, a tool that asks for it itself, a tool that asks for a sign-in, an
approval beside a sign-in, and an approval followed by an interruption or by an error.
On a live session ADK does not wait for the person: it names the call as waiting, gives
the model a first response for it, and goes on. They are regenerated only by
`GEN_ADK_LIVE_PAUSE=1 … adk-live-pause-fixtures.gen.test.ts` and gated by
`adk-live-pause.test.ts`.

**ADK confirmation batch engine fixtures.** `packages/e2e/fixtures/adk-confirm-batch/`
holds runs built by the REAL `@google/adk` engine over a stub model that asks for every tool in one response, with
no key and no network. Each run is two invokes on one session, as in
`adk-resume/`: `<name>.invoke1.native.json` pauses, and
`<name>.invoke2.native.json` is the invoke whose message answers the pause.
- `gated-beside-plain`: one response calls `delete_file`, which requires
  confirmation, and `list_files`, which runs. The host answers the
  `adk_request_confirmation` call with `{"confirmed": true}`.
- `credential-beside-gated`: one response calls `read_mail`, which requests an
  API-key credential and returns an interim result, and `delete_file`. The host
  answers the `adk_request_credential` call with the requested config and a
  placeholder key, and the `adk_request_confirmation` call with
  `{"confirmed": true}`, in one message.

In both runs the engine yields ONE `functionResponse` event for the batch. In
it, the waiting call's response is the engine's pending literal
(`dist/esm/tools/function_tool.js` :208 at 2.5.0, :240 at 2.6.0), and the event carries an empty
`requestedToolConfirmations`. The next event, the invoke's last, is the
confirmation request, and its `requestedToolConfirmations` names the waiting call. The credential request comes before
the batch's event, and the batch's event carries its `requestedAuthConfigs`. No
yielded event carries the placeholder key. `gated-beside-plain` was built at
2.5.0, and `credential-beside-gated` at 2.6.0, where the resume's first event
also records the consumed credential answer in `stateDelta`, under one key the
engine reserves (`__adk_internal_…`). Ids and timestamps are the engine's, so a
rerun is not byte-identical. The files are regenerated only by
`GEN_ADK_CONFIRM_BATCH=1 … adk-confirm-batch-fixtures.gen.test.ts` and gated by
`adk-confirm-batch.test.ts`, which pins each file's sha256 (first 16 hex digits),
checks that the literal is the pinned engine's own text, and pins the stream
facts above.

**ADK Google credential resume fixtures.** `packages/e2e/fixtures/adk-google-credentials/`
holds a run built by the REAL `@google/adk` 2.6.0 engine over a stub model, with
no key and no network: `oauth-exchange`, two invokes on one session as above.
A `GoogleTool` with an OAuth client asks for a credential; the host answers
the `adk_request_credential` call with an authorization response; ADK
exchanges it at Google's token endpoint, the one request the generator answers
itself with a stubbed `fetch`, and the resume's first event stores the
credential in `stateDelta` as a JSON string under a key the engine reserves,
beside the consumed-answer key. Every client and token value is a visibly
synthetic `SYNTHETIC_…` string. The files are regenerated only by
`GEN_ADK_GOOGLE_CREDENTIALS=1 … adk-google-credentials-fixtures.gen.test.ts`
and gated by `adk-google-credentials.test.ts`, which pins each file's sha256
(first 16 hex digits) and the engine facts above, then reads this run and the
`credential-beside-gated` resume through the facet: no `state.delta` holds a
reserved entry (AgJSON §8.0 item 28 (b)), an all-reserved map is the empty
patch, no emitted event holds a synthetic value, and a planted control that
renames the reserved key finds the stored entry on the wire.

`packages/e2e/fixtures/openai-hosted/` holds OpenAI Agents SDK runs that call
built-in (hosted) tools, built by the REAL `@openai/agents` streamed `run()`
over a structural fake Model (no key, no network, tracing off). agents-core
produces the run items, their order and their shapes. The raw Responses events
are the fake model's, modelled on the recorded function_call order. The runs
cover:
- a web_search_call plus a hosted mcp_call, then text;
- two hosted-MCP approval requests that interrupt the run;
- a client-executed shell_call round, then a second round;
- two approvals answered in the same invoke by `onApproval`;
- one approval answered on resume, approved and rejected (a two-invoke pair
  each, sharing its first invoke).

No recorded capture reaches these shapes, and the stub model keeps them out of
the corpus for the same reason as the ADK set. They are regenerated only by
`GEN_OPENAI_HOSTED=1 … openai-hosted-fixtures.gen.test.ts` and gated by
`openai-hosted.test.ts`.

**OpenAI computer-tool engine fixtures.** The same generator and model write
four computer-tool runs into `fixtures/openai-hosted/`, at the
`@openai/agents` version `packages/e2e` pins (0.20.0). No live OpenAI capture is
involved. Each run makes one `computer_call` that carries a pending safety
check, then a text response:
- `computer-safety-ack.native.json`: `onSafetyCheck` acknowledges the check,
  the action runs, and the result's `rawItem.providerData` carries
  `acknowledgedSafetyChecks`;
- `computer-safety-reject.native.json`: `onSafetyCheck` declines, and the SDK
  refuses the action;
- `computer-approval-reject.invoke1.native.json` and `.invoke2.native.json`:
  the call sits behind `needsApproval`, the run is interrupted, and invoke 2
  resumes it with the call rejected;
- `computer-abort.native.json`, SYNTHETIC: the ack run through its
  `tool_called` item, then the output agents-core writes for a computer call
  that cancellation cut short. A cancelled streamed run ends after
  `tool_called` and streams no output item, so this one shape is assembled. Its
  result is agents-core's own `buildComputerAbortResult` (0.20.0
  `dist/runner/streamReconciliation.mjs` :18-28, with the
  `COMPUTER_FALLBACK_SCREENSHOT_DATA_URL` at :4), wrapped as
  `toolExecution.mjs` :1783-1786 wraps it, in a public `RunToolCallOutputItem`
  with output `"aborted"`. The generator reads the constant from the installed
  SDK and fails if the builder's body changes.

The same script was first run at agents-core 0.18.0 and 0.19.0. Its natives
are pinned by sha256 (first 16 hex digits). The generator asserts each one
before it writes, and the gate asserts them again on the committed bytes:
- `computer-safety-reject` is byte-identical to the 0.19.0 run, which equals
  the 0.20.0 run (`2bcaf718ed787344`);
- `computer-approval-reject`'s two invokes, joined by `{"sep":"invoke2"}`, are
  byte-identical to the 0.18.0 run, which equals the 0.19.0 run
  (`c0343a7ca196d6b1`);
- `computer-safety-ack` is `6322550669d66f8e`. Its predecessor is the 0.18.0
  run of the declining script (`72a6983d762586bf`), which executed the action
  because the declined-check route only began refusing at 0.19.0. The two
  differ only by the result's `rawItem.providerData.acknowledgedSafetyChecks`
  member.

**OpenAI failed-handoff engine fixture.** `packages/e2e/fixtures/openai-handoff/`
holds one run built the same way, by the REAL `@openai/agents` streamed `run()`
at the version `packages/e2e` pins (0.22.0) over a structural fake Model, with
no key, no network and tracing off. No live OpenAI capture is involved.
`two-transfers-first-fails.native.json` is one response that asks for two
transfers, then a second response with text; each response reports its own
usage. The first handoff's `onHandoff` throws, and its `errorFunction` builds
the transfer's result. agents-core runs only the first handoff of a step and
drops the later handoff requests from it (0.22.0
`dist/runner/toolExecution.mjs` :1798-1803). It streams the result as a
`tool_output` stamped `executionStatus: "executed"` (:1832-1834), and the
second call gets no run item of any kind. It is regenerated only by
`GEN_OPENAI_HANDOFF=1 … openai-handoff-fixtures.gen.test.ts` and gated by
`openai-handoff.test.ts`, which pins the bytes by sha256 (first 16 hex
digits), the stream's run items, and the shipped facet's events and fold over
it.

**OpenAI hosted MCP calls, live.** `packages/e2e/fixtures/openai-hosted-live/`
holds two LIVE conversations with a hosted MCP tool that needs a person's approval,
`@openai/agents` 0.25.0: `yes.invoke1`/`yes.invoke2` and `no.invoke1`/`no.invoke2`. Ids are
short, the server's answer is made up. Gated by `openai-hosted-live.test.ts`.

**OpenAI refused-call engine fixtures.** `packages/e2e/fixtures/openai-refused/`
holds a shell call and a patch call that a person refused, two invokes each,
built the same way by the REAL `@openai/agents` streamed `run()` over a scripted
model, with no key, no network and tracing off. Each SDK version has a folder of
its name: 0.15.0, the lowest one that the package supports, and 0.25.0. Invoke 1
pauses at the approval; invoke 2 goes on from the saved text of the run, with the
call refused and no text of the app's own. They are regenerated only by
`GEN_OPENAI_REFUSED=1 … openai-refused-fixtures.gen.test.ts`, whose header says
how to name another version, and gated by `openai-refused-fixtures.test.ts`.

**OpenAI end-of-run engine fixtures.** `packages/e2e/fixtures/openai-one-turn/`
holds 52 kinds of run that end in different ways (a text, a tool that ends the
run, an answer in a form of the app's own that fits or doesn't, a reply that is
cut off, a failure and more), each made by the REAL `@openai/agents` `run()` at
0.15.0 and at 0.25.0. The Responses API is a scripted server on the same machine:
no key, no provider, tracing off. `runs.sidecar.json` in each version's folder
says how each run ended and how many replies it asked for. They are regenerated
only by `GEN_OPENAI_ONE_TURN=1 … openai-one-turn-fixtures.gen.test.ts`, whose
header says how to name another version, and gated by
`openai-one-turn-fixtures.test.ts`.

`packages/e2e/fixtures/adk-oracle/` is ground truth for the google-adk
facet's text rendering. It holds streams built by the REAL `@google/adk`
runners (runAsync in SSE, progressive SSE and the default mode, and runLive)
over scripted transports: the Gemini client, the Chrome Prompt API, a Live
socket, and A2A peers (scripted, or the real A2AAgentExecutor over an ADK
app). No key and no network are used. Beside each stream, an oracle sidecar
names the text that each model call, remote window or Live turn was meant to
produce. For Gemini streams that text is what the transport actually
yielded; for the default mode, Chrome and Live it is the scripted reply; for
relays, callbacks and custom agents it is stated by the leg. Each unit names
its source (author, branch, node path, and a relay's window). The legs
cover:
- block and usage tails;
- function calls mid-stream;
- loop, parallel, Workflow and NodeTool roots;
- after-model callbacks that strip or replace a final; after-agent
  callbacks that add text or change state; before-model callbacks that
  answer a pass;
- plugins;
- Chrome streams;
- relay artifacts and status text, including the Python executor's legacy
  wire;
- Live usage, transcription and goAway resumption.

`adk-oracle.test.ts` folds every stream, bare and with host completion, and
checks the fold's text blocks against the intended text as a block partition.
It compares each fold's record (verdict, OVER / UNDER, park, the unit diff,
and whether a non-clean fold is by design, a stated residual or a known
defect) with `expected.json`, exactly in both directions: a fold that moves
either way fails until the expectations are re-stamped with
`ADK_ORACLE_WRITE=1`. The sets are regenerated only by
`GEN_ADK_ORACLE=1 … adk-oracle-fixtures.gen.test.ts`.
`GEN_ADK_ORACLE=check` regenerates into `.tmp/` and compares the records,
not the bytes, because streams carry random ids.

The set is generated at the `@google/adk` version that `packages/e2e` pins
(2.7.0). With ADK's random ids, timestamps and the legs' random state value
masked, 42 leg-modes differ from their 2.6.0 streams.
`packages/e2e/fixtures/adk-oracle-2.6.0/` keeps those as the generator wrote them
at 2.6.0, byte for byte (`HASHES.txt`), with their fold records
(`expected.json`); `adk-engine-2.6.0.test.ts` checks the bytes and pins what
differs. The change that moves text: from 2.7.0 ADK marks a remote agent's
submitted and working status text as a thought, so the legs' units mark it
`thought` and the oracle scores it against the fold's reasoning. An answer that
repeats that text is then a unit of its own. The relay reduction drops the status
message, so these folds don't show the facet's `remoteTaskState` mark;
`relayed-progress.test.ts` covers it. The others move a step's usage and
finish reason onto its function call, and rename a Live usage report's output
count.

51 leg-modes differ between 2.5.0 and 2.6.0, and every fold's record is the same
at both. From 2.6.0, in SSE, a final response without content
that follows the call's streamed text (an after-model callback emptied it and
kept its usage) does not end the agent's turn, so ADK calls the model again,
unless the callback also wrote session state; in the default mode it ends the
turn, as before. In SSE a before-model callback that answers a later call
answers twice, which the leg's units count, and a callback that empties every
final runs the model up to the run's model-call cap
(`strip-every-final-usage-loop` caps it at 8 so its stream stays small; ADK's
default is 500). Also from 2.6.0, `set_model_response` shows its call, its
response and a final model text holding the answer, and a relayed peer's
failure and final aggregate change shape. `packages/e2e/fixtures/adk-oracle-2.5.0/`
keeps those 51 as the generator wrote them at 2.5.0, byte for byte
(`HASHES.txt`), with their fold records (`expected.json`);
`adk-oracle-2.5.0.test.ts` checks the bytes and pins what differs.

Nine progressive-SSE leg-modes differ between their 2.4.0 and 2.5.0 streams;
ADK 2.5.0 no longer runs a tool for a function call that only a partial
response carried. `packages/e2e/fixtures/adk-oracle-2.4.0/` keeps those nine as
the generator wrote them at 2.4.0, byte for byte (`HASHES.txt`), with their
fold records (`expected.json`); their 2.5.0 streams are in
`adk-oracle-2.5.0/` for a leg-mode that changed again at 2.6.0, else in
`adk-oracle/`. The generator neither writes nor deletes either directory.
`adk-oracle-versions.test.ts` checks the bytes and pins what differs:
- At 2.4.0 seven of the nine folds park, bare and host-completed; at 2.5.0
  they fold clean.
- The two `fc-mid-stream-*` folds score MATCH at both versions. At 2.4.0 the
  partial call runs and closes with `tool.done` `ok`. At 2.5.0 ADK does not
  run it, and the fold leaves `tool.start` with no `tool.done`. The text
  oracle cannot see this; the test pins each fold's tool and turn-close
  events.

Two fidelity limits apply to these streams, beside the redaction every
committed native gets:
- Relay customMetadata entries are reduced to what the fold needs
  (`adk-relay-reduce.ts`): `a2a:response` keeps structure only, never text:
  its `kind`, an artifact update's `artifactId` (the relay stream a facet
  window rule keys on), the status `state` and its message's `role` (a
  relayed repeat of the forwarded request is a submitted, user-role status),
  and a recorded task's artifacts as their `artifactId` and each part's
  `kind` (the number of parts the repeat follows). The task and context ids
  stay, and any other relay entry keeps no member.
- A facet that starts reading any other member of those entries needs the
  set regenerated from the engine without the reduction, and its fixtures
  re-captured.

`packages/e2e/fixtures/adk-oauth-state/` holds ADK-Python Workflow runs that
request an OAuth2 credential, as the Python `Runner` yielded them.
`google-adk` 2.14.0 on Python 3.13.12 ran a `Workflow` with one
`FunctionNode` whose `auth_config` is an OAuth2 authorization-code scheme
(`example.test` URLs, the credential key `mail-oauth`, and the client id and
secret seeded by `SEED_` placeholders) over an `InMemorySessionService`. The
node's auth gate runs before its body, so there is no model call and no
network. Each event was written as `Event.model_dump(mode="json",
by_alias=True, exclude_none=True)`, the camelCase form ADK's API server
streams. The runs:
- `wf-oauth`: the gate yields one event holding the `adk_request_credential`
  call. The same event's `actions.stateDelta` holds the OAuth `state` that ADK
  generated for the request, under `adk_oauth_state:<interrupt id>`.
- `wf-oauth-pkce`: the same with the S256 PKCE method. The event's
  `actions.stateDelta` also holds the PKCE verifier credential under
  `adk_oauth_credential:<interrupt id>`.

The `state`, its copy in `authUri` and the PKCE values are random values ADK
generated for the `example.test` server; no value from the environment
reaches any file, and the dumped call omits the client secret. The set holds
natives only: no AgJSON is committed beside them. `provenance.json` records
the versions, the capture times and each file's hash. The runs are not
byte-reproducible. No generator gate rewrites these files.
