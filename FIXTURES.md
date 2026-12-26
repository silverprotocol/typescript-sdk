# The cassette corpus — consumer contract

`packages/e2e/corpus/` is a corpus of **real captured agent-framework wire**: for
each `<scenario>/<framework>` pair, a cassette of native events
(`<framework>.native.json`), the golden normalized AgJSON stream produced from it
(`<framework>.agjson.json`), a coverage sidecar (`<framework>.coverage.json`,
harness-internal), and a provenance sidecar (`<framework>.provenance.json` —
which SDK version, model, and date produced the capture). A scenario that
scripts framework shared state also carries a session-state sidecar
(`<framework>.session-state.json`): the framework's own state, read back after
the run. It is ground truth for the `reduce()` state fold and is never
replayed; the replay gate checks that the fold of the golden equals it. A scenario that also asks for a cross-session read carries a
cross-session-state sidecar (`<framework>.cross-session-state.json`): the
initial state of two fresh sessions opened after the run, one for the
capture's user (`sameUser`) and one for another user (`otherUser`). It shows
which of the run's writes the framework carries into a later session (ADK
keeps `user:` keys per user and `app:` keys per app) and is never replayed.

Downstream projects may consume these cassettes for testing. This document is
the contract for doing that.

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

`packages/e2e/fixtures/adk-pause/` holds ADK pause/completion streams built by
the REAL `@google/adk` engine with a stub model (no key, no network), plus two
truncations cut from a complete run. They exercise engine-produced shapes a
benign live capture cannot reliably reach (confirmation, credential and
request-input pauses, workflow pause/resume, truncation). They are NOT corpus
cassettes: they fail the acceptance filter's "real framework wire" test
because the model is a stub. They are regenerated only by
`GEN_ADK_PAUSE=1 … adk-pause-fixtures.gen.test.ts` and gated by
`adk-pause.test.ts` against AgJSON draft.4 §10 item 25. One more,
`plain-credential-authuri`, is an OAuth2 credential request whose auth URI
the engine itself generates (carrying `state`, `nonce` and a PKCE challenge),
with every credential member seeded by a `SEED_` placeholder. It has its own
gate, `GEN_ADK_AUTH_URI=1`, so regenerating it never rewrites the others.
Three runs differ at the `@google/adk` version that `packages/e2e` pins (2.7.0)
from the 2.1.0 streams they replace, once ADK's random ids and timestamps are
masked: in `after-pause-usage-tail` and `after-pause-sse-credential` the agent
stops at its pause, and `plain-credential`'s auth URI no longer has an empty
`redirect_uri`. `packages/e2e/fixtures/adk-pause-2.1.0/` keeps those three byte
for byte (`HASHES.txt`). The others keep their bytes.

`packages/e2e/fixtures/vercel-signed/streams.json` holds four LIVE tool loops
through the AI SDK (2026-12-26): `@ai-sdk/anthropic` 3.0.150 and 4.0.128 with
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
`frames-0.12.16.json` is what the published 0.12.16 emitted as `ext.vercel.frame`
for each case. `vercel-approval.test.ts` gates both.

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
host stops mid-turn. `@anthropic-ai/claude-agent-sdk` 0.3.319 (CLI 2.1.319)
ran `claude-haiku-5-5` with partial messages on. The claude capture agent's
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
