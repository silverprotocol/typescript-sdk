/**
 * An example, not part of any package: how an app gives its users a file that an
 * agent made on the server. The app owns the storage, the sign-in and the route.
 *
 *  1. The agent gets a tool of the app's own, `share_file`. It takes a path, copies
 *     that file to the app's storage and returns a link to the app's route.
 *  2. The route checks on every request whether this user may see the conversation,
 *     and then redirects to a storage link that expires within a minute.
 *
 * The link in the conversation never expires and gives nobody access by itself. The
 * link that does give access never reaches the model, the events or the stored chat.
 */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, join, resolve, sep } from "node:path";

/** What the app stores about a shared file. */
export interface SharedFile {
  id: string;
  conversationId: string;
  name: string;
  mediaType: string;
}

/**
 * The app's file storage. `link` gives a link that expires, as cloud storages offer
 * it. The storage has to answer with this `contentDisposition`, with the stored media
 * type and with `x-content-type-options: nosniff`, from another origin than the app.
 */
export interface Storage {
  put(file: SharedFile, bytes: Uint8Array): Promise<void>;
  link(file: SharedFile, options: { seconds: number; contentDisposition: string }): Promise<string>;
}

/** The app's database. */
export interface Files {
  add(file: SharedFile): Promise<void>;
  get(id: string): Promise<SharedFile | undefined>;
}

const MAX_BYTES = 20 * 1024 * 1024;
/** Each call stores a copy, and the model decides how often it calls. */
const MAX_FILES_PER_RUN = 20;

/** Only these. HTML and SVG are left out: a browser runs scripts in them. */
const MEDIA_TYPES: Record<string, string> = {
  ".csv": "text/csv",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".json": "application/json",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".txt": "text/plain",
};

/** The model reads this message, so it names no path of the server. */
export class CannotShare extends Error {}

/**
 * Reads a file inside `folder`. The model chose the path, so it can be anything.
 *
 * `folder` holds only files made for the user. It is never the agent's home, its
 * working folder or a folder with settings: everything in it is the user's to have.
 *
 * It does not help when the agent can run commands: such an agent can copy any file
 * it can read into its folder first. Then only a sandbox protects the other files.
 */
async function readInside(folder: string, asked: string): Promise<{ name: string; bytes: Uint8Array }> {
  const refuse = () => { throw new CannotShare("There is no such file in your folder."); };
  // realpath follows every link and removes every "..", so this is where the file really is.
  const root = await realpath(folder).catch(refuse);
  const path = await realpath(resolve(root, asked)).catch(refuse);
  if (!path.startsWith(root + sep)) refuse();
  // Settings, keys and sign-in files often have such a name (.env, .credentials.json, .ssh).
  if (path.slice(root.length).split(sep).some((part) => part.startsWith("."))) refuse();
  // O_NOFOLLOW: the file was not replaced by a link since. O_NONBLOCK: opening a named pipe does not hang.
  // Linux: hold the folder and open the file from it. Whatever is swapped from now on, this stays the file's folder.
  const held = process.platform === "linux" ? await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(refuse) : undefined;
  const inFolder = held === undefined ? dirname(path) : `/proc/self/fd/${held.fd}`;
  const file = await open(join(inFolder, basename(path)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(async () => { await held?.close(); return refuse(); });
  try {
    const { dev } = await stat(root);
    const check = async () => {
      const opened = await file.stat();
      // A second name for the same file (a hard link) can belong to a file outside the folder. It can't when the
      // folder's file system holds nothing else: such a name never crosses from one file system to another.
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== dev) refuse();
      // While Linux removes a name, it lowers the count first and marks the name as gone later. It lets nobody list
      // the folder until both are done, so this waits, and what follows belongs to the count above.
      const list = await opendir(inFolder).catch(refuse);
      await list.read().catch(refuse).finally(() => list.close());
      // The folder can change between the check and the opening. Linux can say where the opened file really is; it
      // writes " (deleted)" after the name of one that is gone, so a name with that ending proves nothing. Elsewhere
      // this only looks a second time, and a program that changes the folder at the right moment can win. On Linux we
      // have not seen that, on its own file systems; a network folder may not keep the order this relies on.
      const opensAt = process.platform === "linux" ? await readlink(`/proc/self/fd/${file.fd}`).catch(refuse) : await realpath(path).catch(refuse);
      if (opensAt !== path || path.endsWith(" (deleted)")) refuse();
      // And the path still leads to this very file, not to one that took its place.
      const there = await lstat(path).catch(refuse);
      if (there.ino !== opened.ino || there.dev !== opened.dev) refuse();
      return opened;
    };
    const opened = await check();
    if (opened.size > MAX_BYTES) throw new CannotShare(`The file is larger than ${MAX_BYTES / 1024 / 1024} MB.`);
    // Reads no more than the size that was checked, even if the file grows meanwhile.
    const bytes = new Uint8Array(opened.size);
    let filled = 0;
    while (filled < bytes.length) {
      const { bytesRead } = await file.read(bytes, filled, bytes.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    // Once more, after reading. In our runs this did not change how often an attack won.
    await check();
    return { name: basename(path), bytes: bytes.subarray(0, filled) };
  } finally {
    await file.close();
    await held?.close();
  }
}

/**
 * The tool's work. The app makes one for each run, and the model gives only `path`:
 * the folder and the conversation are the app's, never the model's to choose.
 */
export function createShareFile(app: { folder: string; conversationId: string; publicUrl: string; storage: Storage; files: Files }) {
  let shared = 0;
  return async (path: string): Promise<{ url: string; name: string; mediaType: string }> => {
    if (shared >= MAX_FILES_PER_RUN) throw new CannotShare(`Only ${MAX_FILES_PER_RUN} files can be shared in one run.`);
    shared++;
    const { name: found, bytes } = await readInside(app.folder, path);
    const mediaType = MEDIA_TYPES[extname(found).toLowerCase()];
    if (mediaType === undefined) throw new CannotShare(`Only these can be shared: ${Object.keys(MEDIA_TYPES).join(" ")}`);
    // The name goes into chat text and into a header.
    const name = found.normalize("NFC").replace(/[^\p{L}\p{M}\p{N} ._-]/gu, "_");
    const file: SharedFile = { id: randomUUID(), conversationId: app.conversationId, name, mediaType };
    // The record first: when storing fails, the app still knows the id and can clean up.
    await app.files.add(file);
    await app.storage.put(file, bytes);
    return { url: `${app.publicUrl.replace(/\/+$/, "")}/files/${file.id}`, name, mediaType };
  };
}

/**
 * The route `GET /files/:id`. `userId` comes from the app's own sign-in, never from
 * the request's query. The answer is the same for a file that does not exist and
 * for one this user may not see.
 */
export function createFileRoute(app: { storage: Storage; files: Files; maySee(userId: string, conversationId: string): Promise<boolean> }) {
  return async (id: string, userId: string | undefined): Promise<{ status: number; headers: Record<string, string> }> => {
    const headers = { "cache-control": "private, no-store", "referrer-policy": "no-referrer" };
    if (!userId) return { status: 401, headers }; // an empty id is nobody, too
    const file = await app.files.get(id);
    if (file === undefined || !(await app.maySee(userId, file.conversationId))) return { status: 404, headers };
    // "attachment": the browser saves the file and does not open it as a page.
    const contentDisposition = `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`;
    return { status: 302, headers: { ...headers, location: await app.storage.link(file, { seconds: 60, contentDisposition }) } };
  };
}

/**
 * For the client: whether a link is one of this app's files. A model writes text, so
 * the text can hold any link. Comparing the beginning is not enough: a browser reads
 * `/files/../account/delete` as `/account/delete`.
 */
export function isFileLink(link: string, publicUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return false;
  }
  const app = new URL(publicUrl);
  const path = `${app.pathname.replace(/\/+$/, "")}/files/`;
  return url.origin === app.origin && url.username === "" && url.password === "" && url.search === "" && url.hash === "" && url.pathname.startsWith(path) && /^[0-9a-f-]{36}$/.test(url.pathname.slice(path.length));
}
