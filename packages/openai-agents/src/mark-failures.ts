/**
 * The SDK turns the failure of a function tool into an ordinary result and doesn't mark it. An app can: with `isError: true` from
 * the tool's `customDataExtractor` (SPEC §8.0 item 41). These two helpers do that for it.
 */
import { endedByClient } from "./input-tools.js";

const isObject = (v: unknown): v is object => typeof v === "object" && v !== null;
const read = (from: unknown, key: string): unknown => (isObject(from) ? Reflect.get(from, key) : undefined);
const callIdOf = (from: unknown): string | undefined => {
  const id = read(read(from, "toolCall"), "callId");
  return typeof id === "string" ? id : undefined;
};

/** The options of a tool, which say of each call whether its `execute` came to its end. */
function marked(options: unknown): unknown {
  const execute = read(options, "execute");
  if (!isObject(options) || typeof execute !== "function") return options;
  const own = read(options, "customDataExtractor");
  /** The calls of this tool whose `execute` has begun, by the run's own `RunContext`. */
  const begun = new WeakMap<object, Map<string, { isDone: boolean }>>();
  /** Runs in which this tool was not told its call: nothing can be said of it there. */
  const unknown = new WeakSet<object>();
  return {
    ...options,
    execute: async (...args: unknown[]): Promise<unknown> => {
      const [, runContext, details] = args;
      const state = { isDone: false };
      const id = callIdOf(details);
      if (isObject(runContext)) {
        if (id === undefined) unknown.add(runContext);
        else begun.set(runContext, (begun.get(runContext) ?? new Map<string, { isDone: boolean }>()).set(id, state));
      }
      const result: unknown = await Reflect.apply(execute, options, args);
      state.isDone = true; // after a time limit nobody looks at it any more
      return result;
    },
    customDataExtractor: async (context: unknown): Promise<unknown> => {
      const data: unknown = typeof own === "function" ? await Reflect.apply(own, options, [context]) : undefined;
      const runContext = read(context, "runContext");
      const id = callIdOf(context);
      if (!isObject(runContext) || id === undefined || unknown.has(runContext)) return data;
      const isDone = begun.get(runContext)?.get(id)?.isDone === true;
      begun.get(runContext)?.delete(id);
      return isDone || endedByClient(context) ? data : { ...(isObject(data) ? data : {}), isError: true };
    },
  };
}

/**
 * Gives the SDK's `tool` function back so that a tool made with it shows when it failed:
 *
 * ```ts
 * const markedTool = markFailures(tool); // once, for all tools of the app
 * const mail = markedTool({ name: "send_mail", parameters, execute });
 * ```
 *
 * A call whose `execute` didn't come to its end closes with the outcome `error`: it threw, ran into its time limit, got input that
 * doesn't fit the tool's schema, or an input guardrail of the tool refused it. The model reads what it reads without this. It
 * can't mark a call whose arguments are no JSON: the SDK asks no function of the app then.
 *
 * @beta
 */
export function markFailures<Make extends (...args: never[]) => unknown>(make: Make): Make {
  return new Proxy(make, { apply: (target, self, [options, ...rest]: unknown[]): unknown => Reflect.apply(target, self, [marked(options), ...rest]) });
}

/** What the SDK tells the model when a tool of an MCP server throws. */
const FAILED = "An error occurred while running the tool.";

/**
 * Gives a server like `server` whose tools show when they failed. The given one stays as it is; give the new one to the agent:
 *
 * ```ts
 * const files = markServerFailures(new MCPServerStreamableHttp({ url }));
 * const agent = new Agent({ name: "Assistant", mcpServers: [files] });
 * ```
 *
 * A result with `isError: true` closes with the outcome `error`, and so does a call that throws. A server with an `errorFunction`
 * of its own keeps that for a call that throws, and such a call then closes as without this.
 *
 * @beta
 */
export function markServerFailures<Server extends object>(server: Server): Server {
  return new Proxy(server, {
    set: (target, name, value): boolean => Reflect.set(target, name, value, target), // a setter can write a private member
    get(target, name): unknown {
      const value: unknown = Reflect.get(target, name, target);
      if (name === "customDataExtractor") {
        return async (context: unknown): Promise<unknown> => {
          const data: unknown = typeof value === "function" ? await Reflect.apply(value, target, [context]) : undefined;
          return read(context, "isError") === true ? { ...(isObject(data) ? data : {}), isError: true } : data;
        };
      }
      if (typeof value !== "function") return value;
      if (name !== "callToolResult" || Reflect.get(target, "errorFunction", target) !== undefined) return value.bind(target);
      return async (...args: unknown[]): Promise<unknown> => {
        try {
          return await Reflect.apply(value, target, args);
        } catch (error) {
          if (read(read(args[3], "signal"), "aborted") === true) throw error; // the run was stopped
          return { isError: true, content: [{ type: "text", text: FAILED }] };
        }
      };
    },
  });
}
