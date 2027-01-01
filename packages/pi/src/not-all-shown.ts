/** A call can have arguments that no event can hold, and the tool gets them after a yes. Who is asked has to know that there are some. */
import { type AgPausedAsk, copyJson, type JsonValue, NOT_ALL_SHOWN, NOT_ALL_SHOWN_TO_CLIENT, toJsonValueSafe } from "@silverprotocol/core";

/** Whether the members of `o` are all that it holds. */
const isPlain = (o: object): boolean => ["[object Object]", "[object Array]"].includes(Object.prototype.toString.call(o));

/** Whether the events of a call lack something of the arguments that its tool gets. `args`: as Pi has them. */
export function hidesArguments(args: unknown): boolean {
  try {
    // As they stand in a reply: the depth counts from there.
    let pairs: [had: unknown, shown: JsonValue | undefined][] = [[[{ arguments: args }], copyJson(toJsonValueSafe([{ arguments: args }]))]];
    while (pairs.length > 0) {
      const inside: typeof pairs = [];
      for (const [had, shown] of pairs) {
        if (had === undefined) continue; // no JSON has it, and a tool can't tell it from a member that isn't there
        if (shown === undefined) return true;
        if (typeof had !== "object" || had === null) {
          if (had !== null && shown === null) return true;
          continue;
        }
        if (typeof shown !== "object" || shown === null || !isPlain(had)) return true;
        for (const name of Object.keys(had)) inside.push([Reflect.get(had, name), Object.hasOwn(shown, name) ? (Reflect.get(shown, name) as JsonValue) : undefined]);
      }
      pairs = inside;
    }
    return false;
  } catch {
    return true; // what can't be read can't be shown either
  }
}

/** The question about such a call: after a yes to it, the call runs. An answer of another kind is the call's result, unless the run waits in the hook. */
const letsItRun = ({ kind, duringRun }: AgPausedAsk): boolean => kind === "approval" || duringRun === true;

const sentenceIn = (message: string | undefined): string | undefined => [NOT_ALL_SHOWN, NOT_ALL_SHOWN_TO_CLIENT].find((one) => message?.endsWith(one) === true);

/** A question's text without the sentence, or undefined if there is no other. */
export function withoutNotAllShown(message: string | undefined): string | undefined {
  const sentence = sentenceIn(message);
  if (message === undefined || sentence === undefined) return message;
  const own = message.slice(0, -sentence.length).trimEnd();
  return own === "" ? undefined : own;
}

/** `ask`, with the sentence at the end of its `message` if the call `hides` something. Not twice. `isClients`: the client runs the call. */
export function withNotAllShown(ask: AgPausedAsk, hides: boolean, isClients = false): AgPausedAsk {
  if (!hides || (!isClients && !letsItRun(ask))) return ask;
  const sentence = isClients ? NOT_ALL_SHOWN_TO_CLIENT : NOT_ALL_SHOWN;
  const message = (ask.message ?? "").trimEnd();
  return sentenceIn(message) !== undefined ? ask : { ...ask, message: message === "" ? sentence : `${message}\n${sentence}` };
}
