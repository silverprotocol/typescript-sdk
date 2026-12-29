/** The relay as a proxy, with the real Claude Code: it keeps the provider's address, and no key of ours reaches it. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { expect, it } from "vitest";
import { freePort, loadFrameworkDeps } from "../capture-cli.js";
import { runCapture } from "../capture.js";
import { census } from "../census.js";
import { serveMock } from "../mcp-mocks/serve.js";
import { Scenario } from "../scenario.js";
import { removeLeftFolders, startRelayProxy } from "./proxy.js";

const listen = (server: Server): Promise<void> => new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

it("Claude Code asks its normal address; the relay puts in the key, and every other host is refused", async () => {
  const seen: { url: string; headers: IncomingHttpHeaders }[] = [];
  const reply = [
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 9, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello." } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ];
  const provider = createServer((req, res) => {
    seen.push({ url: req.url ?? "", headers: req.headers });
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_1" });
    for (const e of reply) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.end();
  });
  await listen(provider);
  const relay = await startRelayProxy({ key: "the-real-one", dollars: 1, base: `http://127.0.0.1:${(provider.address() as AddressInfo).port}` });
  const home = mkdtempSync(join(tmpdir(), "relay-test-"));
  try {
    const env = { PATH: process.env["PATH"], HOME: home, CLAUDE_CONFIG_DIR: home, ANTHROPIC_API_KEY: "a-word", HTTPS_PROXY: relay.url, NODE_EXTRA_CA_CERTS: relay.caFile };
    const messages: { type: string; subtype?: string; result?: string }[] = [];
    for await (const m of query({ prompt: "Say hello.", options: { model: "claude-haiku-5-5", maxTurns: 1, tools: [], settingSources: [], cwd: home, env } })) messages.push(m as never);
    expect(messages.at(-1)).toMatchObject({ type: "result", subtype: "success", result: "Hello." });
    expect(seen.length).toBeGreaterThan(0);
    for (const { url, headers } of seen) {
      expect(url).toMatch(/^\/v1\/messages/);
      expect(headers["x-api-key"]).toBe("the-real-one");
      expect(JSON.stringify(headers)).not.toContain("a-word");
      expect(headers["user-agent"]).toMatch(/claude/i); // its own headers go along
      expect(headers["anthropic-beta"]).toBeTruthy();
    }
    expect(relay.calls()).toBe(seen.length);
    // Another host, asked for by hand.
    const { connect } = await import("node:net");
    const answer = await new Promise<string>((resolve) => {
      const socket = connect(Number(new URL(relay.url).port), "127.0.0.1", () => socket.write("CONNECT example.com:443 HTTP/1.1\r\n\r\n"));
      socket.on("data", (d) => { resolve(String(d)); socket.destroy(); });
    });
    expect(answer).toMatch(/^HTTP\/1\.1 403/);
    expect(relay.otherHosts()).toContain("example.com:443");
  } finally {
    await relay.close();
    provider.closeAllConnections();
    provider.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 120_000);

it("the certificate's key is on disk only while it is made, in a folder of this user alone; the folder goes with the relay", async () => {
  const relay = await startRelayProxy({ key: "k", dollars: 1, base: "http://127.0.0.1:9" });
  const dir = dirname(relay.caFile);
  expect(readdirSync(dir)).toEqual(["ca.pem"]);
  expect(statSync(dir).mode & 0o077).toBe(0);
  await relay.close();
  expect(existsSync(dir)).toBe(false);
});

it("a folder that a killed run left goes at the next start, and one that is in use stays", () => {
  const [left, used] = ["left", "used"].map((n) => join(tmpdir(), `agjson-relay-test-${process.pid}-${n}`)) as [string, string];
  for (const dir of [left, used]) mkdirSync(dir);
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(left, old, old);
  try {
    removeLeftFolders();
    expect([existsSync(left), existsSync(used)]).toEqual([false, true]);
  } finally {
    rmSync(used, { recursive: true, force: true });
  }
});

it("a whole capture of Claude Code goes through it: the scenario's tool runs, and the recording holds no key", async () => {
  const [call, answer] = [{ type: "tool_use", id: "toolu_1", name: "mcp__t__echo", input: {} }, { type: "text", text: "" }];
  const deltas = [{ type: "input_json_delta", partial_json: JSON.stringify({ message: "conformance-probe-haiku55" }) }, { type: "text_delta", text: "Done." }];
  let asked = 0;
  const provider = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += String(d))).on("end", () => {
      asked++;
      const i = body.includes('"tool_result"') ? 1 : 0;
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const e of [
        { type: "message_start", message: { id: `msg_${i}`, type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 9, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: [call, answer][i] },
        { type: "content_block_delta", index: 0, delta: deltas[i] },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: ["tool_use", "end_turn"][i], stop_sequence: null }, usage: { output_tokens: 3 } },
        { type: "message_stop" },
      ]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      res.end();
    });
  });
  await listen(provider);
  const relay = await startRelayProxy({ key: "the-real-one", dollars: 1, base: `http://127.0.0.1:${(provider.address() as AddressInfo).port}` });
  try {
    const scenario = Scenario.parse(JSON.parse(readFileSync(new URL("../../scenarios/echo-haiku55/scenario.json", import.meta.url), "utf8")));
    const deps = { ...(await loadFrameworkDeps("claude", scenario)), serveMock, census };
    const { native, agjson } = await runCapture(scenario, deps, { ports: [await freePort()], framework: "claude", apiKey: "a-word", model: "claude-haiku-5-5", modelProxy: { url: relay.url, caFile: relay.caFile } });
    const kinds = (native as { type: string; subtype?: string }[]).map(({ type, subtype }) => (subtype === undefined ? type : `${type}/${subtype}`));
    expect(kinds).toEqual(["system/init", "assistant", "user", "assistant", "result/success"]); // as in the scenario's recording
    // Two for the conversation. Claude Code also asks for a title of the session, which no recording shows and which costs.
    expect(asked).toBeGreaterThan(2);
    expect(relay.calls()).toBe(asked);
    expect(agjson.length).toBeGreaterThan(0);
    for (const secret of ["the-real-one", "a-word", relay.caFile, relay.url]) expect(JSON.stringify([native, agjson])).not.toContain(secret);
  } finally {
    await relay.close();
    provider.closeAllConnections();
    provider.close();
  }
}, 120_000);
