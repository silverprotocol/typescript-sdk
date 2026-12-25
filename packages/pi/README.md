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

Here `push` is `pi.push` plus your own `send`. Give each ask in a run its own
`askId`: a second ask with the same id replaces the first.

**A parked call has no result yet.** The run closes `paused` with the ask on it.
Pi's placeholder is not sent as a result; your block reason is kept on the ask.

- **To resume,** remove Pi's placeholder from `agent.state.messages`, then call
  `agent.prompt([toolResult])` with a new normalizer. A result written into
  `agent.state.messages` before `continue()` never reaches the stream.
- **If the run fails after the park,** the turn still closes `paused`, and the
  error gets a turn of its own.
- **If Pi carries on in the same run,** the block becomes the call's error result
  and the ask is over. Queued steering or follow-up messages cause this, so clear
  them before you park.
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
- **Child agents run inside a tool don't appear.** Give each one its own normalizer.
- A tool event that arrives after its run closed is carried as an ext event, not
  as a result.

Tested on recorded runs of a real Pi 1.11.0 `Agent` with Pi's fake provider, and
the same runs give the same events on every release from 1.1.0. Pi's minor
releases can contain breaking changes, so the supported range stops at the next one.
