/** host-names.ts: the `type` of each report that a host pushes into a normalizer. See host-report.ts. */

/** The run returned normally. `result`: the answer that the app has checked against its schema.
 * @beta
 */
export const HOST_COMPLETE = "__host_complete__";
/** The host itself stopped the run.
 * @beta
 */
export const HOST_CANCELLED = "__host_cancelled__";
/** The run threw. Each package documents the members it reads.
 * @beta
 */
export const HOST_ERROR = "__host_error__";
/** A call waits for a person, and the framework's stream doesn't say so.
 * @beta
 */
export const HOST_ASK = "__host_ask__";
/** The app no longer waits for the answer to a {@link HOST_ASK}, and no result of its call follows: it was answered, the time
 *  ran out, or the app gave it up.
 * @beta
 */
export const HOST_ASK_END = "__host_ask_end__";
/** The app gave the framework the result of a call that a paused turn had left to its caller. Pushed before the first event
 *  of the run that takes it.
 * @beta
 */
export const HOST_TOOL_RESULT = "__host_tool_result__";
/** How inputs of the thread stand, for the clients of this stream. `inputs`: a list of `AgInputStanding`. Push it when a run's
 *  turn has ended; while one is open it is refused. {@link StreamAssembler.inputReport} reads it.
 * @beta
 */
export const HOST_INPUT_REPORT = "__host_input_report__";
/** A call was refused, by a person or by the host. Without it such a call can look like one that failed.
 * @beta
 */
export const HOST_DENIED = "__host_denied__";
/** A call may have run before the run stopped, and the framework was told no so that it doesn't run again. Its result is
 *  an error, and no refusal. Not needed where the framework's stream shows such a call as an error.
 * @beta
 */
export const HOST_STARTED = "__host_started__";
