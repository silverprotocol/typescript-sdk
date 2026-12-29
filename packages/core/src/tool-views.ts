/**
 * tool-views.ts: the app's word on which view belongs to which tool, for a
 * framework that does not hand over what the tool's server declared.
 */
import type { z } from "zod";
import type { AgClosedEvent, AgEvent, JsonValue } from "./agjson.js";
import { cloneValue } from "./clone.js";
import { UnsupportedOptionError } from "./failure.js";
import { givenOption } from "./given-option.js";
import type { Normalizer } from "./stream-assembler.js";
import { caught, toldOnce } from "./told-once.js";

/**
 * The key in a call's `toolMetadata` under which the view stands that its tool declares.
 *
 * @beta
 */
export const TOOL_VIEW_KEY = "agjson/view";

/**
 * A view as a tool declares it: where a client finds it, for example `ui://weather/card`.
 *
 * @beta
 */
export interface ToolView {
  readonly resourceUri: string;
}

/**
 * The option of every framework package for the views of an app's tools.
 *
 * @beta
 */
export interface ToolViewOptions {
  /**
   * The view of a tool, or `undefined` if it has none. `serverName` is the MCP server of the tool, where the framework
   * names it.
   *
   * This is your app's word, the tool's server hasn't declared it: a client mounts what you answer here. Where the
   * framework names a view itself, that one goes out. The function is asked once for a call in a run, when the call
   * starts, so it can answer from a list of tools that is still growing. Give the same answer for a tool throughout a
   * conversation. It has to answer at once: a promise counts as no view.
   */
  readonly toolView?: ((toolName: string, serverName: string | undefined) => ToolView | undefined) | undefined;
  /**
   * Is told when `toolView` fails or gives no valid view, once for each tool and for 20 tools at most. Without it, that
   * goes to `console.warn`.
   */
  readonly onToolViewProblem?: ((problem: ToolViewProblem) => void) | undefined;
}

/**
 * Why a call has no view although the app was asked for one. It holds nothing of what the app's function gave or threw.
 *
 * @beta
 */
export interface ToolViewProblem {
  readonly toolName: string;
  /** For the log, in English. */
  readonly reason: string;
}

/** `toolview`, `toolViews`, `tool_view`: a slip of the pen would silently do nothing. */
const LOOKS_LIKE_IT = /^tool[_-]?views?$/i;

type AskedTool = { readonly name: string; readonly serverName?: string | undefined };

/** Far longer than any real address; it goes out with every event of the call. */
const LONGEST_ADDRESS = 2_048;

/** The address alone; what else stands beside it has no place on the wire. */
function viewIn(value: unknown): ToolView | undefined {
  const resourceUri: unknown = typeof value === "object" && value !== null ? Reflect.get(value, "resourceUri") : undefined;
  return typeof resourceUri === "string" && resourceUri !== "" && resourceUri.length <= LONGEST_ADDRESS ? { resourceUri } : undefined;
}

/** A client that mounts a view looks for its data in `uiData` alone. */
const withData = (ev: CallEvent): CallEvent =>
  ev.type === "tool.done" && ev.structuredContent !== undefined && ev.uiData === undefined ? { ...ev, uiData: cloneValue(ev.structuredContent) } : ev;

type CallEvent = Extract<z.infer<typeof AgClosedEvent>, { type: "tool.start" | "tool.done" | "tool.args.assembled" }>;
const isOfCall = (ev: AgEvent): ev is CallEvent => ev.type === "tool.start" || ev.type === "tool.done" || ev.type === "tool.args.assembled";

/**
 * Puts the view that the option `toolView` gives for a tool on the events of its calls, as
 * `toolMetadata["agjson/view"]`: on each `tool.start` and `tool.done`, and on `tool.args.assembled` where that has a
 * `toolMetadata`. A view that is there already stays. A result of a call with a view, whose `structuredContent` a client
 * needs for it, has that in `uiData` too, the one place where a view finds its data; what stands there already stays.
 * Nothing else changes, a result's own `_meta` least of all.
 *
 * Wrap the finished normalizer, outside of {@link withAtomicPush}: then the app's function is asked once for a call,
 * also when a run is rebuilt. Without the option it still does one thing: a view that the framework names on a call only
 * also goes on the call's result.
 *
 * `toolOf` is for a call whose start was in an earlier run: the tool of a result that comes alone, where the package
 * knows it.
 *
 * Throws an {@link UnsupportedOptionError} for a `toolView` that is no function, and for a misspelt name.
 *
 * @beta
 */
export function withToolViews(
  normalizer: Normalizer,
  options: ToolViewOptions | undefined,
  toolOf?: (toolCallId: string) => AskedTool | undefined,
): Normalizer {
  for (const name in options) {
    if (name !== "toolView" && LOOKS_LIKE_IT.test(name)) throw new UnsupportedOptionError(name, "nothing, there is no such option. It is called toolView");
  }
  const ask = givenOption(options, "toolView");
  const told = givenOption(options, "onToolViewProblem");
  if (ask !== undefined && typeof ask !== "function") throw new UnsupportedOptionError("toolView", "a function");
  if (told !== undefined && typeof told !== "function") throw new UnsupportedOptionError("onToolViewProblem", "a function");

  // The one answer for each call of this run, with the tool it is for: some frameworks use an id twice.
  const views = new Map<string, { tool: AskedTool | undefined; view: ToolView | undefined }>();
  const warnOnce = toldOnce((told as ToolViewOptions["onToolViewProblem"]) ?? (({ toolName, reason }: ToolViewProblem) => console.warn(`toolView: no view for the tool ${JSON.stringify(toolName)}, ${reason}`)));

  const answerFor = ({ name, serverName }: AskedTool): ToolView | undefined => {
    try {
      const answer: unknown = Reflect.apply(ask as Function, undefined, [name, serverName]);
      if (answer === undefined) return undefined;
      const late = caught(answer);
      const view = viewIn(answer);
      if (view !== undefined) return view;
      warnOnce(name, late ? "because the function gave a promise" : `because the answer has no resourceUri of 1 to ${LONGEST_ADDRESS} characters`);
    } catch {
      warnOnce(name, "because the function threw an error");
    }
    return undefined;
  };

  const viewOf = (toolCallId: string, tool: () => AskedTool | undefined): ToolView | undefined => {
    if (!views.has(toolCallId)) {
      const asked = ask === undefined ? undefined : tool();
      if (asked === undefined) return undefined;
      views.set(toolCallId, { tool: asked, view: answerFor(asked) });
    }
    return views.get(toolCallId)?.view;
  };

  const withView = (ev: AgEvent): AgEvent => {
    if (!isOfCall(ev)) return ev;
    if (ev.type === "tool.start") {
      // The same start again keeps the answer; the start of another tool is another call, and nothing of the first is its.
      const before = views.get(ev.toolCallId);
      if (before !== undefined && (before.tool?.name !== ev.name || before.tool.serverName !== ev.serverName)) views.delete(ev.toolCallId);
    }
    const metadata = ev.toolMetadata;
    if (metadata !== undefined && Object.hasOwn(metadata, TOOL_VIEW_KEY)) {
      // The framework's own word. It also stands for later events of the call that lack it.
      const native = viewIn(metadata[TOOL_VIEW_KEY]);
      if (native !== undefined) views.set(ev.toolCallId, { tool: ev.type === "tool.start" ? { name: ev.name, serverName: ev.serverName } : views.get(ev.toolCallId)?.tool, view: native });
      return native === undefined ? ev : withData(ev); // the key as the package made it: what a framework says goes through its own check there
    }
    if (ev.type === "tool.args.assembled" && metadata === undefined) return ev;
    const view = viewOf(ev.toolCallId, () => (ev.type === "tool.start" ? { name: ev.name, serverName: ev.serverName } : toolOf?.(ev.toolCallId)));
    return view === undefined ? ev : withData({ ...ev, toolMetadata: { ...metadata, [TOOL_VIEW_KEY]: { ...view } } });
  };

  return {
    push: (native) => normalizer.push(native).map(withView),
    flush: () => normalizer.flush().map(withView),
  };
}
