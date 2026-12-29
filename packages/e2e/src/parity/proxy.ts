/**
 * The relay for a client that runs in a process of its own and has to keep the provider's normal address, because it asks
 * otherwise if it gets another one (Claude Code does). It stands as an HTTPS proxy, with a certificate made for this run: the
 * client asks api.anthropic.com as always, the relay answers in its place and holds the key. Every other host is refused.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, request } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Relay, startRelay } from "./live.js";

const HOST = "api.anthropic.com";

/** The certificate's own key stands in a folder that only this user can read (mkdtemp), until openssl's child has written both
 *  files: then the key is read and its file is gone. What a killed run left is removed at the next start.
 *
 *  Known: a run that lasts for more than an hour loses its folder when another one starts. That is harmless, because only the
 *  public certificate is in it by then, and the client read that when it started. So nothing goes into this folder that a
 *  running capture still needs. */
const FOLDER = "agjson-relay-";
const LEFT_AFTER_MS = 60 * 60 * 1000;
export function removeLeftFolders(now = Date.now()): void {
  for (const name of readdirSync(tmpdir()).filter((n) => n.startsWith(FOLDER))) {
    try {
      if (now - statSync(join(tmpdir(), name)).mtimeMs > LEFT_AFTER_MS) rmSync(join(tmpdir(), name), { recursive: true, force: true });
    } catch {
      // Another run removed it, or it isn't ours.
    }
  }
}

export interface RelayProxy extends Omit<Relay, "url"> {
  /** For HTTPS_PROXY. */
  url: string;
  /** For NODE_EXTRA_CA_CERTS. */
  caFile: string;
  /** Hosts that were asked for and refused. */
  otherHosts(): readonly string[];
}

export async function startRelayProxy(o: { key: string; dollars: number; /** for its own test */ base?: string }): Promise<RelayProxy> {
  removeLeftFolders();
  const dir = mkdtempSync(join(tmpdir(), FOLDER));
  const [keyFile, caFile] = [join(dir, "key.pem"), join(dir, "ca.pem")];
  const relay = await startRelay({ keys: { anthropic: o.key }, dollars: o.dollars, everyHeader: true, ...(o.base !== undefined ? { base: o.base } : {}) });
  const remove = (): void => rmSync(dir, { recursive: true, force: true });
  process.on("exit", remove);
  const close = async (): Promise<void> => {
    await relay.close();
    remove();
    process.off("exit", remove);
  };
  let own: { key: Buffer; cert: Buffer };
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", `/CN=${HOST}`, "-addext", `subjectAltName=DNS:${HOST}`, "-keyout", keyFile, "-out", caFile], { stdio: "ignore" });
    own = { key: readFileSync(keyFile), cert: readFileSync(caFile) };
    rmSync(keyFile); // from here on only this process has it
  } catch {
    await close();
    throw new Error("openssl is needed for the relay's certificate.");
  }
  const sockets = new Set<Socket>();
  const others = new Set<string>();
  const inside = createTlsServer(own, (req, res) => {
    const { port } = new URL(relay.url);
    const on = request({ host: "127.0.0.1", port, method: req.method, path: req.url, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
      answer.on("error", () => res.destroy());
    });
    on.on("error", () => res.destroy());
    res.on("close", () => on.destroy());
    req.pipe(on);
  });
  const proxy = createServer((_, res) => res.writeHead(403).end());
  proxy.on("connect", (req, socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket)).on("error", () => socket.destroy());
    if (req.url !== `${HOST}:443`) {
      others.add(String(req.url).slice(0, 100));
      return void socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    }
    const to = connect((inside.address() as AddressInfo).port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 OK\r\n\r\n");
      to.pipe(socket);
      socket.pipe(to);
    });
    to.on("error", () => socket.destroy());
    socket.on("close", () => to.destroy());
  });
  for (const server of [inside, proxy]) await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
    caFile,
    otherHosts: () => [...others],
    spent: relay.spent,
    calls: relay.calls,
    refused: relay.refused,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      for (const server of [inside, proxy]) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      await close();
    },
  };
}
