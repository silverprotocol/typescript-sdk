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

Here `push` is `pi.push` plus your own `send`. A parked run closes `paused` with
the ask on it. Queued steering or follow-up messages make Pi carry on in spite of
the park, so clear them first.

To resume with a late result, pass it to `agent.prompt([toolResult])`. A result
written into `agent.state.messages` before `continue()` never reaches the stream.

## What is left out

| What | Default | Option |
| --- | --- | --- |
| System messages (your prompt and tool schemas) | a marker, no content | `systemMessages: true` |
| User messages Pi repeats | not emitted | `userMessages: true` |
| Tool `details` | emitted as `uiData`; they can hold local paths | `redactDetails` |
| Diagnostics | type and code only | none |

Pi's error text is passed on as Pi wrote it. If your provider or gateway can put
secrets in error messages, filter `turn.error` before showing it to users.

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
- **Child agents run inside a tool don't appear.** Give each one its own normalizer.
- A tool event that arrives after its run closed is carried as
  `ext.silverprotocol.frame`, not as a result.

Built and tested against Pi 1.11.0. Pi's minor releases can contain breaking
changes, so the supported range stops at the next one.
