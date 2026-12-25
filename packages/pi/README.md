# @silverprotocol/pi

AgJSON normalizer for the **Pi agent framework**
([`@earendil-works/pi-agent-core`](https://github.com/earendil-works/pi)).
It listens to a Pi `Agent` and translates each event into framework-neutral
AgJSON. It doesn't replace Pi, and it never imports it.

## Use

```ts
import { Agent } from "@earendil-works/pi-agent-core";
import { createPiNormalizer } from "@silverprotocol/pi";

// One normalizer per run: build a new one for each prompt() or continue().
const pi = createPiNormalizer({ threadId });
const stop = agent.subscribe((event, signal) => {
  for (const ev of pi.push(event, signal)) send(ev);
});
try {
  await agent.prompt("Hello");
} finally {
  stop();
  for (const ev of pi.flush()) send(ev);
}
```

- **Pass `signal`.** Pi emits no event for some cancels. Without the signal,
  such a run closes as a success.
- **Pass `threadId`** if you store events by thread. Pi reports no thread, so
  the default `"pi"` is only a placeholder.
- **`send` must not throw.** Pi awaits its listeners, and a listener that throws
  fails the user's run. `push()` itself never throws.

A Pi run becomes one AgJSON turn, and each Pi turn inside it becomes a step.

## Approvals need your help

Pi emits nothing when a run waits for a person, or when a person says no. Your
`beforeToolCall` hook knows, so it has to say so. **If it doesn't, a run that is
waiting for approval closes as a success.**

```ts
import { PI_HOST_ASK, PI_HOST_DENIED } from "@silverprotocol/pi";

const ask = { askId: `approve_${toolCall.id}`, kind: "approval", message: "Run this?", toolCallId: toolCall.id };

// Before you wait, or before you park the run with { block: true, terminate: true }:
push({ type: PI_HOST_ASK, ask });

// When the person refused, before you return { block: true }:
push({ type: PI_HOST_DENIED, toolCallId: toolCall.id });
```

Here `push` is `pi.push` plus your own `send`.

- **Push the ask before the hook blocks,** with that call's own `toolCallId`. An
  ask that comes after the blocked result is too late to hold it back.
- **Give each ask in a run its own `askId`.** A second ask with the same id
  replaces the first.

**A parked call has no result yet.** The run closes `paused` with the ask on it.
Pi's placeholder is not sent as a result. Your block text is stored with the ask in
the paused record, as its `reason`, or as `metadata.blockReason` if you gave a
reason. It is not on the live ask, and an app may show it to a person.

- **To resume,** remove Pi's placeholder from `agent.state.messages`, then call
  `agent.prompt([toolResult])` with a new normalizer. A result written into
  `agent.state.messages` before `continue()` never reaches the stream.
- **If the run fails after the park,** the turn still closes `paused`, and the
  error gets a turn of its own.
- **If Pi carries on in the same run,** the block becomes the call's error result
  and the ask is over. Pi stops only when every call of the step ends with
  `terminate: true`, so a sibling call that ran keeps it going. So does a queued
  steering or follow-up message.
- **If the run fails while your hook is still waiting,** the turn closes with the
  error. The ask was sent live but is not in the stored record.

## What is left out, and what is not

| What | Default | Option |
| --- | --- | --- |
| System messages (your prompt and tool schemas) | a marker, no content | `systemMessages: true` |
| User messages Pi repeats | not emitted | `userMessages: true` |
| Tool `details` | emitted as `uiData`; they can hold local paths | `redactDetails` |
| Diagnostics | type and code only | none |
| Custom messages, and event types this package doesn't know | **sent whole**, live only | none |

**Error text is passed on as Pi wrote it.** It is in `turn.error.message`, or in
`turn.done.outcome.message` when the model refused or was stopped for safety. If
your provider or gateway can put secrets in error messages, filter both before
showing them to users. When a hook throws after a failed model call, only the
first failure is reported.

## Limits

- **Only the `Agent` class.** The Pi coding agent wraps the same events, but it
  retries and ends turns differently, and is not supported.
- **`agentLoop()` never ends its stream when a callback throws.** Use `Agent`, or
  push `{ type: PI_HOST_ERROR, message }` yourself.
- **OpenAI refusals look like normal answers.** Pi turns the refusal into plain
  text (Responses) or drops it (Chat Completions).
- **A Google prompt block arrives as an error** with Pi's text, not as
  `prompt.blocked`.
- **A `deferred` reply closes as a success with no answer yet**
  (`finishReason: "other"`, `finishReasonRaw: "deferred"`).
- **When a model call fails, text that already streamed stays,** even if Pi's
  final message no longer has it. A tool call that was cut off has no arguments.
- **Two calls with the same id at the same time** keep their own results. If their
  text is identical but their structured results differ, the structured results are
  left off and carried as ext events, because Pi doesn't say which is whose.
- **Usage of a message you inject** is left out, with one exception: an old model
  reply put back with Pi's own fields, followed by a callback of yours that throws
  before the model is called, is counted as a new reply.
- **Child agents run inside a tool don't appear.** Give each one its own normalizer.
- A tool event that arrives after its run closed is carried as an ext event, not
  as a result.

The tests replay recorded runs of a real Pi 1.11.0 `Agent`, without a live
provider. `fixtures/record.mjs` in the repository makes the recordings and runs on
older releases too. Pi's minor releases can contain breaking changes, so the
supported range stops at the next one.
