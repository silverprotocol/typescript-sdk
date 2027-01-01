/**
 * Tools that take more than a yes. The SDK can approve a call only as the model wrote it, and it has no
 * tool that a client runs. A tool that is wrapped here gets, when it runs, what the answers to the
 * pause brought for this one call.
 */

type Invoke = (runContext: never, input: string, details?: never) => Promise<unknown>;
/** The SDK's function tool, as far as it is used here.
 * @beta
 */
export interface OpenaiFunctionTool {
  readonly type: "function";
  readonly name: string;
  readonly invoke: Invoke;
}

/** What an answer brought for one call: the arguments it runs with, or the result that a client's run of it gave. */
type Brought = { original: string } & ({ input: string } | { result: unknown });
type Kind = { of: "editable"; fits: (input: unknown) => boolean } | { of: "client"; asksPerson: boolean };

const KINDS = new WeakMap<object, Kind>();
/** What is brought to the calls of one paused run, by the run's own `RunContext`: a tool gets that very
 *  object when its run goes on, and no other pause has it. A call id and the app's context can repeat. */
const WAITING = new WeakMap<object, { pause: object; calls: Map<string, Brought> }>();

const isObject = (v: unknown): v is object => typeof v === "object" && v !== null;
const read = (from: unknown, key: string): unknown => (isObject(from) ? Reflect.get(from, key) : undefined);

/** Takes what was brought for this call, once. Throws, and so ends the run, when it belongs to a call with other arguments. */
function take(runContext: unknown, input: string, details: unknown): Brought | undefined {
  const calls = isObject(runContext) ? WAITING.get(runContext)?.calls : undefined;
  const call = read(details, "toolCall");
  const id = read(call, "callId");
  const brought = typeof id === "string" ? calls?.get(id) : undefined;
  if (calls === undefined || brought === undefined) return undefined;
  calls.delete(String(id));
  if ((read(call, "arguments") ?? input) !== brought.original) throw new Error("An answer to another call has this id, so it did not run.");
  return brought;
}

/** The calls that a client has run, by the run's own `RunContext`. */
const RUN_BY_CLIENT = new WeakMap<object, Set<string>>();
/** Whether a client's result ended this call: the tool's own `execute` never runs then. Once for each. */
export function endedByClient(context: unknown): boolean {
  const runContext = read(context, "runContext");
  return isObject(runContext) && RUN_BY_CLIENT.get(runContext)?.delete(String(read(read(context, "toolCall"), "callId"))) === true;
}

/** Whether somebody said yes to this call. */
function wasApproved(runContext: unknown, toolName: string, details: unknown): boolean {
  const callId = read(read(details, "toolCall"), "callId");
  const ask: unknown = read(runContext, "isToolApproved");
  return typeof ask === "function" && Reflect.apply(ask, runContext, [{ toolName, callId: typeof callId === "string" ? callId : "" }]) === true;
}

/** `tool` with another `invoke`. The SDK reads a tool's members, so a copy is a tool like it. */
function wrapped<Tool extends OpenaiFunctionTool>(tool: Tool, kind: Kind, invoke: Invoke): Tool {
  const copy: Tool = { ...tool, invoke };
  KINDS.set(copy, kind);
  return copy;
}

/**
 * A tool whose arguments a person may change when approving it. `fits` says whether changed arguments may
 * run: check them as strictly as those of the model, because the tool's input guardrails see only the
 * model's. Changed arguments that don't fit are refused, and neither they nor the original run.
 *
 * An approved call of such a tool runs only with what `answers()` brought to this very run. Without it, for
 * example in a run that was saved after the answer and restored, nobody knows whether the yes was for
 * other arguments: the call doesn't run, and the run fails.
 *
 * @beta
 */
export function editable<Tool extends OpenaiFunctionTool>(tool: Tool, fits: (input: unknown) => boolean): Tool {
  return wrapped(tool, { of: "editable", fits }, async (runContext, input, details) => {
    const brought = take(runContext, input, details);
    if (brought !== undefined && "input" in brought) return tool.invoke(runContext, brought.input, details);
    if (wasApproved(runContext, tool.name, details)) throw new Error("This call was approved, but not by an answer to this very run, so it did not run. Answer the saved pause again.");
    return tool.invoke(runContext, input, details);
  });
}

/**
 * A tool that the client runs: its result is what the client sends for the call. Create it with
 * `needsApproval: true`, so that the run waits: without it the run fails. Its own `execute` never runs.
 *
 * `asksPerson: true` is for a tool that only asks the person something: then the `reply` of a yes is its result. Without it such
 * a reply is refused, since a client can have meant it as changed arguments.
 *
 * @beta
 */
export function clientTool<Tool extends OpenaiFunctionTool>(tool: Tool, options: { readonly asksPerson?: boolean } = {}): Tool {
  return wrapped(tool, { of: "client", asksPerson: options.asksPerson === true }, async (runContext, input, details) => {
    const brought = take(runContext, input, details);
    if (brought === undefined || !("result" in brought)) throw new Error("No client has sent a result for this call.");
    RUN_BY_CLIENT.set(runContext, (RUN_BY_CLIENT.get(runContext) ?? new Set<string>()).add(String(read(read(details, "toolCall"), "callId"))));
    return brought.result;
  });
}

/** What kind of tool an open request is for, or `undefined` for one that is not wrapped. */
export function kindOf(item: unknown): Kind | undefined {
  const name = read(read(item, "rawItem"), "name");
  const tools = read(read(item, "agent"), "tools");
  const named = Array.isArray(tools) ? tools.filter((tool) => read(tool, "name") === name) : [];
  // With two tools of one name, nobody can say which of them will run.
  return named.length === 1 ? KINDS.get(named[0] as object) : undefined;
}

/** Whether something can be brought to this paused run: no other pause that waits has its `RunContext`. */
export function canBring(pause: object): boolean {
  const context = read(pause, "_context");
  if (!isObject(context)) return false;
  const waiting = WAITING.get(context);
  return waiting === undefined || waiting.pause === pause || waiting.calls.size === 0;
}

/** Leaves what was brought for the calls of a paused run, in place of anything left there before. */
export function bring(pause: object, calls: Map<string, Brought>): void {
  const context = read(pause, "_context");
  if (isObject(context)) WAITING.set(context, { pause, calls });
}

/** The names under which a run's context keeps the decision on a request. */
function nameOf(item: unknown): { toolName: unknown; callId: unknown } {
  const rawItem = read(item, "rawItem");
  return { toolName: read(item, "toolName") ?? read(item, "name") ?? read(rawItem, "name"), callId: read(rawItem, "callId") ?? read(rawItem, "id") };
}

/** The names of the calls that have none on the wire. */
export const BUILTIN_NAMES: ReadonlyMap<unknown, string> = new Map([
  ["shell_call", "builtin:shell"],
  ["apply_patch_call", "builtin:apply_patch"],
  ["computer_call", "builtin:computer"],
  ["program", "builtin:program"],
]);

/** The tool that a request asks for, as its `tool.start` names it: a hosted MCP request is for the server's own tool. */
export function toolOfRequest(rawItem: unknown): { name: string; serverName?: string } | undefined {
  const data = read(rawItem, "providerData");
  const isHosted = read(rawItem, "type") === "hosted_tool_call";
  const name = isHosted ? read(data, "name") : (read(rawItem, "name") ?? BUILTIN_NAMES.get(read(rawItem, "type")));
  const server = isHosted ? (read(data, "server_label") ?? read(data, "serverLabel")) : undefined;
  if (typeof name !== "string" || name === "") return undefined;
  return { name, ...(typeof server === "string" && server !== "" ? { serverName: server } : {}) };
}

/** The name of the tool that a request is for. */
export function toolNameOf(item: unknown): string | undefined {
  const { toolName } = nameOf(item);
  return typeof toolName === "string" ? toolName : undefined;
}

/** What a run's context says of a request: yes, no, or nothing yet. */
function decided(context: unknown, item: unknown): unknown {
  const call = (name: string, argument: unknown): unknown => {
    const method = read(context, name);
    return typeof method === "function" ? Reflect.apply(method, context, [argument]) : undefined;
  };
  const { toolName, callId } = nameOf(item);
  // A hosted request has a list of its own. The SDK's own class says it, and nothing public does.
  return call("_getHostedMcpApprovalStatus", item) ?? (typeof toolName === "string" ? call("isToolApproved", { toolName, callId }) : undefined);
}

/** Whether the saved run has a yes for a request that still waits: the call may have run before the server stopped. */
export const hasYes = (pause: object, item: unknown): boolean => decided(read(pause, "_context"), item) === true;

/** Whether it has a no: then the SDK goes on with that no, and nobody is asked any more. */
export const hasNo = (pause: object, item: unknown): boolean => decided(read(pause, "_context"), item) === false;

/** The message of that no. */
export function messageOfNo(pause: object, item: unknown): unknown {
  const context = read(pause, "_context");
  const call = (name: string, args: unknown[]): unknown => {
    const method = read(context, name);
    return typeof method === "function" ? Reflect.apply(method, context, args) : undefined;
  };
  const { toolName, callId } = nameOf(item);
  // As for the no itself, only the SDK's own class says it of a hosted request.
  return call("_getHostedMcpRejectionMessage", [item]) ?? (typeof toolName === "string" && typeof callId === "string" ? call("getRejectionMessage", [toolName, callId]) : undefined);
}

/**
 * Whether a no to this request would not hold: the run already has a yes for it, and in this version of the
 * SDK (before 0.16.1) the yes wins. So the call would run, for example a second time after a restart. The SDK
 * itself is asked, on an empty context: a yes and then a no, and what counts.
 */
export function keepsItsYes(pause: object, item: unknown): boolean {
  const context = read(pause, "_context");
  if (!isObject(context) || decided(context, item) !== true) return false;
  try {
    const empty: unknown = Reflect.construct(context.constructor, []);
    for (const name of ["approveTool", "rejectTool"]) Reflect.apply(read(empty, name) as () => void, empty, [item]);
    return decided(empty, item) !== false;
  } catch {
    return true;
  }
}
export type { Brought };
