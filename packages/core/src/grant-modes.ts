/**
 * grant-modes.ts: "once" and "always" on an approval that comes from the framework's own stream. The app says which modes a
 * tool's approval offers; core puts them on the question, and never says what one of them means.
 */
import type { z } from "zod";
import { type AgClosedEvent, type AgEvent, AgGrantMode, type AgPausedAsk } from "./agjson.js";
import { UnsupportedOptionError } from "./failure.js";
import { givenOption } from "./given-option.js";
import { HOST_ASK } from "./host-names.js";
import type { Normalizer } from "./stream-assembler.js";
import { caught, toldOnce } from "./told-once.js";
import { saysNotAllShown } from "./not-all-shown.js";

/**
 * The option of every framework package's normalizer for the ways in which a person can say yes.
 *
 * @beta
 */
export interface GrantModeOptions {
  /**
   * The ways to say yes to a call of this tool, for example once or always, or `undefined` for a plain yes. Each needs an
   * `id` and the `label` that the person reads. The label has to say how far the yes reaches: no package can check it.
   *
   * Leave the option out if a client of this stream doesn't say `hitl.grantModes` in its capabilities. Such a client sends
   * a yes without a mode, and that is refused.
   *
   * `serverName` is the MCP server of the tool, where the framework names it. **On a framework that names none, a rule by
   * server holds nothing:** two tools of one name can't be told apart there, and an "always" for one reaches both.
   *
   * The function is asked once for each question. It has to answer at once: a promise counts as no modes, and so does an
   * error. The question then takes a plain yes, and nothing else is lost. The same holds for a question whose tool isn't
   * known: if you report one yourself, name it beside the `ask`, as `toolName` and `serverName`.
   *
   * Give `grantModes: true` to the package's input converter too, and store the paused turn's `asks`: the answer is checked
   * against them.
   */
  readonly grantModes?: ((toolName: string, serverName: string | undefined) => readonly AgGrantMode[] | undefined) | undefined;
  /**
   * Is told when `grantModes` fails or gives no valid list, once for each tool and for 20 tools at most. Without it, that
   * goes to `console.warn`.
   */
  readonly onGrantModesProblem?: ((problem: GrantModesProblem) => void) | undefined;
}

/**
 * Why an approval has no modes although the app was asked for them. It holds nothing of what the app's function gave or threw.
 *
 * @beta
 */
export interface GrantModesProblem {
  readonly toolName: string;
  /** For the log, in English. */
  readonly reason: string;
}

/** `grantmodes`, `grantMode`, `grant_modes`: a slip of the pen would silently do nothing. */
const LOOKS_LIKE_IT = /^grant[_-]?modes?$/i;
const refuseSlips = (options: object | undefined): void => {
  for (const name in options) if (name !== "grantModes" && LOOKS_LIKE_IT.test(name)) throw new UnsupportedOptionError(name, "nothing, there is no such option. It is called grantModes");
};

type Read = Extract<z.infer<typeof AgClosedEvent>, { type: "tool.start" | "hitl.ask" | "turn.done" }>;
const isRead = (ev: AgEvent): ev is Read => ev.type === "tool.start" || ev.type === "hitl.ask" || ev.type === "turn.done";

/** The modes as the wire has them, nothing beside. `undefined`: it is no list of modes. */
export function modesIn(value: unknown, needsLabel: boolean): AgGrantMode[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const modes: AgGrantMode[] = [];
  for (const one of value as unknown[]) {
    const read = AgGrantMode.safeParse(one);
    if (!read.success || read.data.id === "" || (needsLabel && !read.data.label?.trim())) return undefined;
    const { id, label, description } = read.data;
    if (modes.some((mode) => mode.id === id)) return undefined;
    modes.push({ id, ...(label !== undefined ? { label } : {}), ...(description !== undefined ? { description } : {}) });
  }
  return modes;
}

/**
 * Puts the modes that the option `grantModes` gives for a tool on each approval of one of its calls: on `hitl.ask`, and the
 * same ones on the question in the paused turn's `asks`. A question that has modes of its own keeps them, and one whose
 * tool nobody knows gets none.
 *
 * A question that says that not all details of its call can be shown has no modes, also none of its own, with the option and without it: a
 * person can't make a rule of what the card doesn't show. It takes a plain yes or a no.
 *
 * Wrap the finished normalizer, outside of {@link withAtomicPush}: then the app's function is asked once for a question, also
 * when a run is rebuilt.
 *
 * `toolOf` is for a call whose start wasn't in this run before the question, where the package knows its tool: the start was
 * in an earlier run, or the question comes first. A question that the app reports can name its tool itself, as `toolName`
 * and `serverName` beside the `ask`; what the stream says of the call counts first. Without any of them, such a question gets
 * no modes.
 *
 * Throws an {@link UnsupportedOptionError} for a `grantModes` that is no function, and for a misspelt name.
 *
 * @beta
 */
export function withGrantModes(
  normalizer: Normalizer,
  options: GrantModeOptions | undefined,
  toolOf?: (toolCallId: string) => { readonly name: string; readonly serverName?: string | undefined } | undefined,
): Normalizer {
  refuseSlips(options);
  const ask = givenOption(options, "grantModes");
  const told = givenOption(options, "onGrantModesProblem");
  if (ask !== undefined && typeof ask !== "function") throw new UnsupportedOptionError("grantModes", "a function");
  if (told !== undefined && typeof told !== "function") throw new UnsupportedOptionError("onGrantModesProblem", "a function");

  const warnOnce = toldOnce((told as GrantModeOptions["onGrantModesProblem"]) ?? (({ toolName, reason }) => console.warn(`grantModes: a plain approval for the tool ${JSON.stringify(toolName)}, ${reason}`)));
  // Neither forgets anything before the run ends, like the ids of tool calls everywhere in core: a question can come long after
  // its call, and must have the same modes in the paused turn.
  const tools = new Map<string, { name: string; serverName?: string | undefined }>();
  /** The one answer for each question of this run, by its id and its call. */
  const given = new Map<string, readonly AgGrantMode[] | undefined>();
  /** The questions whose card isn't whole. */
  const notWhole = new Set<string>();

  const reportedTool = (native: unknown): void => {
    try {
      const { type, ask: one, toolName: name, serverName } = (native ?? {}) as { type?: unknown; ask?: { toolCallId?: unknown }; toolName?: unknown; serverName?: unknown };
      if (type !== HOST_ASK || typeof name !== "string" || typeof one?.toolCallId !== "string" || tools.has(one.toolCallId)) return;
      tools.set(one.toolCallId, { name, serverName: typeof serverName === "string" ? serverName : undefined });
    } catch {
      // An object that throws when it is read: the package says so.
    }
  };

  const answerFor = (app: (...names: never[]) => unknown, toolCallId: string): readonly AgGrantMode[] | undefined => {
    const tool = tools.get(toolCallId) ?? toolOf?.(toolCallId);
    if (tool === undefined) return undefined;
    try {
      const answer: unknown = Reflect.apply(app, undefined, [tool.name, tool.serverName]);
      if (answer === undefined) return undefined;
      const late = caught(answer);
      const modes = late ? undefined : modesIn(answer, true);
      if (modes !== undefined) return modes.length > 0 ? modes : undefined;
      warnOnce(tool.name, late ? "because the function gave a promise" : "because the answer is no list of modes, each with an id of its own and a label");
    } catch {
      warnOnce(tool.name, "because the function threw an error");
    }
    return undefined;
  };

  const withModes = <Ask extends Pick<AgPausedAsk, "askId" | "kind" | "toolCallId" | "message" | "grantModes">>(one: Ask): Ask => {
    if (one.kind !== "approval") return one;
    const key = JSON.stringify([one.askId, one.toolCallId]);
    if (saysNotAllShown(one.message)) notWhole.add(key); // the live question and the paused one say the same
    if (notWhole.has(key)) {
      const { grantModes: _, ...rest } = one;
      return rest as Ask;
    }
    if (ask === undefined || one.toolCallId === undefined || Object.hasOwn(one, "grantModes")) return one;
    if (!given.has(key)) given.set(key, answerFor(ask as never, one.toolCallId));
    const modes = given.get(key);
    return modes === undefined ? one : { ...one, grantModes: modes.map((mode) => ({ ...mode })) };
  };

  const read = (ev: AgEvent): AgEvent => {
    if (!isRead(ev)) return ev;
    if (ev.type === "tool.start") tools.set(ev.toolCallId, { name: ev.name, serverName: ev.serverName });
    else if (ev.type === "hitl.ask") return withModes(ev);
    else if (ev.outcome.type === "paused") return { ...ev, outcome: { ...ev.outcome, asks: ev.outcome.asks.map(withModes) } };
    return ev;
  };
  return {
    push: (native) => {
      reportedTool(native);
      return normalizer.push(native).map(read);
    },
    flush: () => normalizer.flush().map(read),
  };
}

/**
 * Whether an input converter was made with `grantModes: true`. For the packages: each gives the answer to
 * {@link checkAnswerSet}. Throws an {@link UnsupportedOptionError} for anything but `true` and `false`, for example the
 * function, which belongs to the normalizer, and for a misspelt name.
 *
 * @beta
 */
export function usesGrantModes(setup: object | undefined): boolean {
  refuseSlips(setup);
  const on = givenOption(setup, "grantModes");
  if (on !== undefined && typeof on !== "boolean") throw new UnsupportedOptionError("grantModes", "true or false in an input converter. The function that names the modes goes to the normalizer");
  return on === true;
}
