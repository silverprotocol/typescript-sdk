/** What the five converters say of themselves means the same, and what the model wrote goes to no client by a list of what is missing. */
import { AgInputRefusedError, type AgInputSupport } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { NATIVES } from "./grant-modes.natives.js";
import { createAdkInput } from "@silverprotocol/google-adk";
import { createClaudeInput } from "@silverprotocol/claude-agent-sdk";
import { createOpenaiInput } from "@silverprotocol/openai-agents";
import { createPiInput } from "@silverprotocol/pi";
import { createVercelInput } from "@silverprotocol/vercel-ai";

type Converter = {
  support: AgInputSupport;
  openAsks(pause: unknown): readonly { toolCall?: { name: string; input?: unknown } }[];
  check(pause: unknown, given: unknown[], host: unknown): { missing: readonly object[]; waiting?: readonly object[] };
  answers(pause: unknown, given: unknown[], host: unknown): unknown;
};
const CONVERTERS = {
  claude: createClaudeInput, openai: createOpenaiInput, adk: createAdkInput, vercel: createVercelInput, pi: createPiInput,
} as unknown as Record<string, () => Converter>;

describe.each(Object.keys(CONVERTERS))("%s", (name) => {
  const converter = CONVERTERS[name]!();
  it("names kinds of input, members of an input, and content types each in its own place", () => {
    const { kinds, members, contentTypes } = converter.support;
    expect(kinds).toEqual(expect.arrayContaining(["start", "send", "stop"]));
    for (const kind of kinds) expect(["start", "send", "interject", "stop"]).toContain(kind);
    expect([...members].sort()).toEqual(["answers", "messages", "results", "run"]);
    for (const type of contentTypes ?? []) expect(["text", "image", "audio", "file", "document", "data", "resource-link"]).toContain(type);
  });
  it("gives the call of an open question to the server alone", () => {
    const host = { started: [], inputIds: ["in1"] };
    const pause = NATIVES[name]!.pause();
    const [open] = converter.openAsks(pause);
    expect(open?.toolCall?.name).toMatch(/pay$/);
    expect(JSON.stringify(open!.toolCall!.input).length).toBeGreaterThan(4);
    const nothing = [[], [{ forInputId: "in1", answers: [] }], [{ answers: [{ askId: "another", status: "resolved" }] }]];
    for (const given of nothing) {
      const lists: (readonly object[] | undefined)[] = [];
      const { missing, waiting } = converter.check(NATIVES[name]!.pause(), given, host);
      lists.push(missing, waiting);
      try {
        converter.answers(NATIVES[name]!.pause(), given, host);
        expect.unreachable("a set without an answer goes in");
      } catch (error) {
        expect(error).toBeInstanceOf(AgInputRefusedError);
        lists.push((error as AgInputRefusedError).missing);
      }
      expect(missing.length + (lists.at(-1)?.length ?? 0)).toBeGreaterThan(0);
      for (const one of lists.flatMap((list) => list ?? [])) expect(["ask", "key", "mayHaveRun", "pause", "runBy", "unclear"]).toEqual(expect.arrayContaining(Object.keys(one)));
    }
  });
});
