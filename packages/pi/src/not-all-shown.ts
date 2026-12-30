/** A call can have arguments that no event can hold, and the tool gets them after a yes. Who is asked has to know that there are some. */
import { type AgPausedAsk, copyJson, type JsonValue, toJsonValueSafe } from "@silverprotocol/core";

/** Says that the card doesn't have all of the arguments, and never what is missing. The same words in every package. */
export const NOT_ALL_SHOWN = "Not all details of this call can be shown. If you say yes, it runs with those too.";

/** Whether the events of a call lack something of the arguments that its tool gets. `args`: as Pi has them. */
export function hidesArguments(args: unknown): boolean {
  if (typeof args !== "object" || args === null) return false;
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
        if (typeof shown !== "object" || shown === null) return true;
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

/** A question's text without the sentence, or undefined if there is no other. */
export function withoutNotAllShown(message: string | undefined): string | undefined {
  if (message?.endsWith(NOT_ALL_SHOWN) !== true) return message;
  const own = message.slice(0, -NOT_ALL_SHOWN.length).trimEnd();
  return own === "" ? undefined : own;
}

/** `ask`, with the sentence at the end of its `message` if the call `hides` something. Not twice. */
export function withNotAllShown(ask: AgPausedAsk, hides: boolean): AgPausedAsk {
  if (!hides || !letsItRun(ask)) return ask;
  const message = (ask.message ?? "").trimEnd();
  return message.endsWith(NOT_ALL_SHOWN) ? ask : { ...ask, message: message === "" ? NOT_ALL_SHOWN : `${message}\n${NOT_ALL_SHOWN}` };
}
