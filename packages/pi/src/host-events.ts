/** The events that a host pushes beside Pi's own. No client sees them. Those with a name from core mean the same on every package. */
import { HOST_ASK, HOST_ASK_END, HOST_CANCELLED, HOST_COMPLETE, HOST_DENIED, HOST_ERROR, HOST_INPUT_REPORT, HOST_STARTED } from "@silverprotocol/core";

/** `type` of the event a host pushes when the run itself threw and Pi emitted
 *  no terminal (the low-level `agentLoop()`): `{type, message, code?, retriable?, usage?}`.
 *  `usage` is an AgJSON usage for work no Pi event reported. Write `message` for
 *  your users: it always goes out, so never pass on the text of a caught error. */
export const PI_HOST_ERROR = HOST_ERROR;

/**
 * `type` of the event a host pushes when a call waits for a person:
 * `{type, ask, input?}`, where `ask` is an AgJSON paused ask and `ask.toolCallId` is
 * Pi's own tool call id. Push it from the hook, before it waits or blocks.
 *
 * `input`: the hook's `args`, as they are. If they are others than the card shows, the question says at its end that not all
 * details can be shown. Nothing of them goes out.
 *
 * A call blocked with `terminate: true` after its ask is parked: the turn closes
 * `paused` and the call has no result yet. If Pi carries on in the same run
 * (a queued message makes it), the block becomes the call's error result and the
 * ask is over. An ask also ends when its call finishes in any other way.
 *
 * @beta
 */
export const PI_HOST_ASK = HOST_ASK;

/**
 * `type` of the event a host pushes when a person refused a call:
 * `{type, toolCallId}`. Push it before the hook returns its block. The call's
 * result is then recorded as `denied`; without it a blocked call is an `error`.
 * For a call an earlier run parked, push it to the new run's normalizer before
 * the `prompt()` that brings the result.
 *
 * @beta
 */
export const PI_HOST_DENIED = HOST_DENIED;

/**
 * `type` of the event a host pushes for a call that its client runs: `{type, toolCallId}`, with Pi's own id of this one call.
 * Push it from the hook, before it blocks the call with `terminate: true`. At the run's end the turn then closes `paused` and
 * lists the call in `openCalls`, and nobody is asked to approve it. If the events can't show all of the call's arguments, it
 * becomes a question that says so.
 *
 * Name only a call that your hook hands to the client, and never one that it refuses: clients would wait for it.
 *
 * @beta
 */
export const PI_HOST_CLIENT_CALL = "__host_client_call__";

/**
 * `type` of the event a host pushes when it no longer waits for the answer to an ask, and no result
 * of its call follows: `{type, askId}`. It was answered, its time ran out, or the app gave it up.
 *
 * Pi sends no result for a call that a tool made itself. So push this once an ask about such a call
 * is answered: without it the turn closes `paused` although the run has finished.
 *
 * @beta
 */
export const PI_HOST_ASK_END = HOST_ASK_END;

/**
 * `type` of the event a host pushes for each raw event of the provider, from
 * Pi's `onProviderStreamEvent` hook: `{type, data}`. Pi drops some of what they
 * say: the pages an answer names, that the model refused, why Google blocked a
 * prompt, and OpenAI's mark for interim text. Clients get these, in the reply
 * they belong to. Nothing else of the event is kept or sent.
 *
 * @beta
 */
export const PI_HOST_PROVIDER_EVENT = "__host_provider_event__";

/**
 * `type` of the event a host pushes when it stopped the run: `{type}`. The turn
 * then closes as cancelled, whatever Pi said last. Pi's own signal says the same,
 * if you pass it to `push()`.
 *
 * @beta
 */
export const PI_HOST_CANCELLED = HOST_CANCELLED;

/**
 * `type` of the event a host pushes when the run has returned: `{type, result?}`.
 * `result` is the answer as the app parsed and checked it; it becomes the turn's
 * `outcome.result`. Only with the option `hostCompletion`, because Pi's stream
 * says by itself that a run has finished. Without it, the event changes nothing.
 *
 * @beta
 */
export const PI_HOST_COMPLETE = HOST_COMPLETE;

/**
 * `type` of the event a host pushes for a call that may have run before a stop
 * and doesn't run again: `{type, toolCallId}`, before the `prompt()` that brings
 * its result. Clients then read that it is not known whether the call ran, where
 * they would read only that it failed. `createPiInput()` gives you this event.
 *
 * @beta
 */
export const PI_HOST_STARTED = HOST_STARTED;

/**
 * `type` of the event a host pushes to tell clients where the inputs stand that they sent: `{type, inputs}`, with the
 * entries of an `input.update`. It goes out only after a run has ended and while no turn is open; anywhere else, and if it
 * can't be read, clients get a notice that holds nothing of it. It opens and changes no turn of a run.
 *
 * @beta
 */
export const PI_HOST_INPUT_REPORT = HOST_INPUT_REPORT;
