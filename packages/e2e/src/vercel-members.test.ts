/**
 * Every part of the AI SDK's stream and every member of it. The type below has each of them from the SDK's own types, so a
 * part or a member that a new version adds is a type error here until somebody has decided about it: `sent`, or `stays`,
 * and then it is on the list of what this package leaves out (vercel-ai/mapping.json).
 */
import { readFileSync } from "node:fs";
import type { GeneratedFile, LanguageModelUsage, TextStreamPart, ToolSet } from "ai";
import { expect, it } from "vitest";

type Part = TextStreamPart<ToolSet>;
type Names<T> = T extends unknown ? Exclude<keyof T, "type"> : never;
type Fate = "sent" | "stays";
type Table<T> = { [K in Names<T> & string]-?: Fate };
const [sent, stays] = ["sent", "stays"] as const;

const PARTS: { [K in Part["type"]]: Table<Extract<Part, { type: K }>> } = {
  start: {}, ping: {}, "reset-step": {},
  "text-start": { id: sent, providerMetadata: sent }, "text-delta": { id: sent, text: sent, providerMetadata: sent }, "text-end": { id: sent, providerMetadata: sent, citations: sent },
  "reasoning-start": { id: sent, providerMetadata: sent }, "reasoning-delta": { id: sent, text: sent, providerMetadata: sent }, "reasoning-end": { id: sent, providerMetadata: sent },
  custom: { kind: sent, providerMetadata: sent },
  "tool-input-start": { id: sent, toolName: sent, title: sent, dynamic: sent, providerExecuted: sent, inputEncoding: sent, toolMetadata: sent, providerMetadata: stays },
  "tool-input-delta": { id: sent, delta: sent, providerMetadata: stays }, "tool-input-end": { id: sent, providerMetadata: stays },
  source: { sourceType: sent, id: sent, url: sent, title: sent, mediaType: sent, filename: sent, providerMetadata: sent },
  file: { file: sent, providerMetadata: sent }, "reasoning-file": { file: sent, providerMetadata: sent },
  "tool-call": { toolCallId: sent, toolName: sent, input: sent, title: sent, dynamic: sent, invalid: sent, error: sent, providerExecuted: sent, providerMetadata: sent, toolMetadata: sent },
  "tool-result": { toolCallId: sent, toolName: stays, title: stays, input: sent, output: sent, dynamic: sent, preliminary: sent, providerExecuted: stays, providerMetadata: sent, toolMetadata: sent },
  "tool-error": { toolCallId: sent, toolName: stays, title: stays, input: sent, error: sent, dynamic: sent, providerExecuted: stays, providerMetadata: sent, toolMetadata: sent },
  "tool-output-denied": { toolCallId: sent, toolName: stays, dynamic: stays, providerExecuted: stays },
  "tool-approval-request": { approvalId: sent, toolCall: sent, reason: sent, isAutomatic: sent, signature: stays },
  "tool-approval-response": { approvalId: sent, toolCall: sent, approved: sent, reason: sent, providerExecuted: sent },
  "steering-message": { id: sent, message: sent, stepNumber: sent },
  "start-step": { request: stays, warnings: sent },
  "finish-step": { response: sent, usage: sent, performance: stays, finishReason: sent, rawFinishReason: sent, providerMetadata: sent, runningToolResults: stays, lateToolCallIds: stays },
  finish: { finishReason: sent, rawFinishReason: sent, stoppedBy: sent, totalUsage: sent },
  abort: { reason: sent }, error: { error: sent }, raw: { rawValue: sent },
};
const FILE: Table<GeneratedFile> = { base64: sent, mediaType: sent, uint8Array: stays, text: stays, providerMetadata: stays };
const RESPONSE: Table<Extract<Part, { type: "finish-step" }>["response"]> = { id: sent, modelId: sent, headers: stays, timestamp: stays };
const USAGE: Table<LanguageModelUsage> = { inputTokens: sent, inputTokenDetails: sent, outputTokens: sent, outputTokenDetails: sent, totalTokens: sent, raw: stays };

it("a member of the AI SDK's stream that stays here is on the list of what is left out, and one that is sent is not", () => {
  const { notCarried, omissions } = JSON.parse(readFileSync(new URL("../../vercel-ai/mapping.json", import.meta.url), "utf8")) as { notCarried: { native: string; member?: string }[]; omissions: { what: string }[] };
  const listed = new Set(notCarried.map(({ native, member }) => `${native} ${member ?? ""}`));
  const all: [string, Fate][] = Object.entries(PARTS).flatMap(([part, members]) => Object.entries(members).map(([member, fate]): [string, Fate] => [`${part} ${member}`, fate]));
  for (const part of ["file", "reasoning-file"]) all.push(...Object.entries(FILE).map(([member, fate]) => [`${part} file.${member}`, fate] as [string, Fate]));
  all.push(...Object.entries(RESPONSE).map(([member, fate]) => [`finish-step response.${member}`, fate] as [string, Fate]));
  for (const at of ["finish-step usage", "finish totalUsage"]) all.push(...Object.entries(USAGE).map(([member, fate]) => [`${at}.${member}`, fate] as [string, Fate]));
  expect(omissions.map(({ what }) => what)).toContain("The signature of a request for approval"); // an omission of the spec's own
  const wrong = all.filter(([name, fate]) => name !== "tool-approval-request signature" && listed.has(name) !== (fate === "stays")).map(([name]) => name);
  expect(wrong).toEqual([]);
});
