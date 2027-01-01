/** What a question says when the card of its call doesn't show all that the tool gets. */
import { type AgEvent, type AgPausedAsk, JSON_SAFE_MAX_DEPTH, type JsonValue, NOT_ALL_SHOWN, NOT_ALL_SHOWN_TO_CLIENT, sameArguments } from "@silverprotocol/core";

const SENTENCES = [NOT_ALL_SHOWN, NOT_ALL_SHOWN_TO_CLIENT];
/** Whether the words of a question end with one of the sentences. */
export const saysNotAllShown = (words: string): boolean => SENTENCES.some((one) => words.endsWith(one));

/** How deep the arguments of a call begin in Claude Code's message, where the card takes them from. */
const BEGINS_AT = 4;
const isHolder = (v: unknown): v is object => typeof v === "object" && v !== null;

/** Whether the arguments hold something that no event can. For a question whose card is not known. */
export function hasUnshowable(args: unknown): boolean {
  try {
    let layer: unknown[] = [args];
    for (let depth = BEGINS_AT; layer.length > 0; depth++) {
      if (layer.some((one) => typeof one === "number" && !Number.isFinite(one))) return true;
      const holders = [...new Set(layer.filter(isHolder))];
      if (holders.length > 0 && depth >= JSON_SAFE_MAX_DEPTH) return true;
      if (holders.some((one) => Object.hasOwn(one, "__proto__"))) return true;
      layer = holders.flatMap((one): unknown[] => Object.values(one));
    }
    return false;
  } catch {
    return true; // what can't be read can't be shown either
  }
}

/** Whether the saved arguments, which the tool gets, have something that the card doesn't, or has in another way. */
export function differsFromCard(saved: unknown, card: JsonValue): boolean {
  try {
    let pairs: [had: unknown, shown: unknown][] = [[saved, card]];
    while (pairs.length > 0) {
      const inside: typeof pairs = [];
      for (const [had, shown] of pairs) {
        if (had === undefined) continue; // no JSON has it
        if (!isHolder(had)) {
          if (had !== shown) return true;
          continue;
        }
        if (!isHolder(shown) || Array.isArray(had) !== Array.isArray(shown)) return true;
        for (const name of Object.keys(had)) {
          if (!Object.hasOwn(shown, name) || name === "__proto__") return true;
          inside.push([Reflect.get(had, name), Reflect.get(shown, name)]);
        }
      }
      pairs = inside;
    }
    return false;
  } catch {
    return true;
  }
}

/** The question, with the sentence at the end of its words. Only a request for approval: a yes to it runs the call. Not twice.
 *  It takes a plain yes or a no: nobody can allow for always what isn't shown. */
export function withNotAllShown<Ask extends Pick<AgPausedAsk, "kind" | "message" | "grantModes">>(ask: Ask, hides: boolean, isClients = false): Ask {
  const own = (ask.message ?? "").trimEnd();
  const isSaid = saysNotAllShown(own);
  if (ask.kind !== "approval" || (!hides && !isSaid) || (isSaid && ask.grantModes === undefined)) return ask;
  const sentence = isClients ? NOT_ALL_SHOWN_TO_CLIENT : NOT_ALL_SHOWN;
  const said = { ...ask, message: isSaid ? ask.message : own === "" ? sentence : `${own}\n${sentence}` };
  Reflect.deleteProperty(said, "grantModes");
  return said;
}

/** The question without the sentence. */
export function withoutNotAllShown(ask: AgPausedAsk): AgPausedAsk {
  const sentence = SENTENCES.find((one) => ask.message?.endsWith(one) === true);
  if (sentence === undefined || ask.message === undefined) return ask;
  const { message, ...rest } = ask;
  const own = message.slice(0, -sentence.length).trimEnd();
  return own === "" ? rest : { ...rest, message: own };
}

type Known = Extract<AgEvent, { type: "tool.args.assembled" | "tool.done" | "hitl.ask" | "turn.done" }>;
const isKnown = (e: AgEvent): e is Known => e.type === "tool.args.assembled" || e.type === "tool.done" || e.type === "hitl.ask" || e.type === "turn.done";

/**
 * Puts the sentence into the questions of paused calls. It compares the arguments that Claude Code saved with the card as it went
 * out. A run that goes on can report the pause again without a card: then an earlier comparison counts, and where there is none,
 * the question has the sentence, so that it never says less than the first one did. A question that the app reports is compared
 * if the app says beside it what the tool gets.
 */
type PausedCall = { readonly id: string; readonly input: unknown };
export function createNotAllShown(): {
  /** Whether the card of a paused call is known to hide a part. Asked before the events of its pause exist. */
  hides(call: PausedCall): boolean;
  /** The app has named this call as one that its client runs. */
  name(callId: string): void;
  /** `reported`: what the app says the tool gets, if it did so with the question that it reports. */
  say(events: AgEvent[], call: PausedCall | undefined, isEnd: boolean, reported?: { readonly input: unknown }): AgEvent[];
} {
  /** The arguments on the cards of the calls that have no result yet, by the call. */
  const cards = new Map<string, JsonValue>();
  /** What a comparison gave, by the question. */
  const compared = new Map<string, boolean>();
  /** The calls of which a part is known to be hidden. */
  const hidden = new Set<string>();
  const named = new Set<string>();
  const hides = (call: PausedCall): boolean => {
    const card = cards.get(call.id);
    if (card === undefined ? hasUnshowable(call.input) : call.input === undefined || differsFromCard(call.input, card)) hidden.add(call.id);
    return hidden.has(call.id);
  };
  const sayIt = (events: AgEvent[], call: PausedCall | undefined, isEnd: boolean, reported?: { readonly input: unknown }): AgEvent[] => {
    const say = <Ask extends Pick<AgPausedAsk, "askId" | "kind" | "message" | "toolCallId">>(ask: Ask): Ask => {
      const { askId, toolCallId } = ask;
      if (toolCallId === undefined || !askId.startsWith(`approval_${toolCallId}@`)) return withNotAllShown(ask, compared.get(askId) === true, toolCallId !== undefined && named.has(toolCallId));
      const card = cards.get(toolCallId);
      const isComparable = call?.id === toolCallId && card !== undefined;
      // A question that had the sentence keeps it: its turn closes with the same words.
      if (compared.get(askId) !== true && (isComparable || !compared.has(askId))) compared.set(askId, !isComparable || call.input === undefined || differsFromCard(call.input, card));
      return withNotAllShown(ask, compared.get(askId) === true, named.has(toolCallId));
    };
    const said = events.map((e): AgEvent => {
      if (!isKnown(e)) return e;
      if (e.type === "tool.args.assembled") cards.set(e.toolCallId, e.input);
      else if (e.type === "tool.done") cards.delete(e.toolCallId);
      else if (e.type === "hitl.ask") {
        // Without a card nothing can be compared.
        const card = e.toolCallId === undefined ? undefined : cards.get(e.toolCallId);
        if (reported !== undefined) compared.set(e.askId, card === undefined || !sameArguments(reported.input, card));
        return say(e);
      }
      else if (e.outcome.type === "paused") return { ...e, outcome: { ...e.outcome, asks: e.outcome.asks.map(say) } };
      return e;
    });
    if (isEnd) cards.clear();
    return said;
  };
  return { hides, name: (callId) => void named.add(callId), say: sayIt };
}
