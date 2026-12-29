/**
 * One top-level turn for one run. The normalizer keeps its books by the model's replies: each has an id of
 * its own there, and opens and closes like a turn. Here the replies become messages of the one turn of
 * their run, and this is the only place that closes it.
 */
import { type AgOutcome, type AgUsage, type JsonValue, type SeqlessEvent, StreamAssembler } from "@silverprotocol/core";

type TurnDoneFields = Parameters<StreamAssembler["closeTurnDone"]>[1];
type TurnErrorFields = Parameters<StreamAssembler["closeTurnError"]>[1];
type Rec = { readonly [k: string]: unknown };
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

/** Calls that someone other than the provider answers: the SDK, the app or a person. The model is asked again after them. */
function asksForWork(item: Rec): boolean {
  switch (item["type"]) {
    case "function_call":
    case "mcp_approval_request":
    case "computer_call":
    case "apply_patch_call":
      return true;
    case "shell_call": {
      const environment = item["environment"];
      return !(isRec(environment) && typeof environment["type"] === "string" && environment["type"] !== "local");
    }
    case "tool_search_call":
      return item["execution"] !== "server";
    default:
      return false;
  }
}

/**
 * THE GUESS, and the one place where it is made: does a run end with this reply? The SDK's stream has no
 * event for the end of a run. So without the app's word a reply that asks for no work is taken as the last
 * one, if the last message that its end lists has a text and is no commentary (SPEC §8.0 item 14). A refusal
 * is no text: the SDK throws after most of them. `isMapped`: whether this package knows an item's kind;
 * nobody can say what follows one that it doesn't know.
 */
export function looksLast(output: unknown, isMapped: (item: unknown) => boolean): boolean {
  if (!Array.isArray(output) || !output.every((item) => isRec(item) && isMapped(item) && !asksForWork(item))) return false;
  const last: unknown = output.filter((item) => isRec(item) && item["type"] === "message").at(-1);
  if (!isRec(last) || last["phase"] === "commentary" || !Array.isArray(last["content"])) return false;
  return last["content"].some((part) => isRec(part) && part["type"] === "output_text" && typeof part["text"] === "string" && part["text"] !== "");
}

/** Whether a finished reply asks for no work and its last message holds a refusal and nothing else. The SDK then ends the run
 *  with an error, which the app reports. */
export function endsInRefusal(output: unknown, isMapped: (item: unknown) => boolean): boolean {
  if (!Array.isArray(output) || !output.every((item) => isRec(item) && isMapped(item) && !asksForWork(item))) return false;
  const last: unknown = output.filter((item) => isRec(item) && item["type"] === "message").at(-1);
  if (!isRec(last) || !Array.isArray(last["content"]) || last["content"].length === 0) return false;
  return last["content"].every((part) => isRec(part) && part["type"] === "refusal");
}

/** The members that both report, added up. One that a reply lacks is left out: a sum without it would be too low. */
function addUp(sum: AgUsage, more: AgUsage | undefined): AgUsage | undefined {
  if (more === undefined) return undefined;
  const out: { [k: string]: unknown } = { cumulative: false };
  for (const [name, value] of Object.entries(more)) {
    const had = (sum as { [k: string]: unknown })[name];
    if (typeof value === "number" && typeof had === "number") out[name] = had + value;
  }
  return out as AgUsage;
}

/** The replies' usage and what an app reports for more work. A count that only the report has is left out, since it would read
 *  as all of the turn's, and so is a total that the report lacks. `brokeOff`: only the report can tell of a reply that did,
 *  so a count that it lacks is not known. */
function withMore(usage: AgUsage, more: AgUsage, brokeOff: boolean): AgUsage | undefined {
  const { totalTokens: _total, ...counts } = usage;
  const out: AgUsage = { ...(brokeOff ? {} : counts), ...addUp(usage, more) };
  return Object.values(out).some((value) => typeof value === "number") ? out : undefined;
}

export class RunAssembler extends StreamAssembler {
  /** Without the app's word on the end of the run: whether a reply may close the turn. */
  readonly #guesses: boolean;
  /** Reply → the turn of its run. A nested turn is in no entry, and keeps its id. */
  readonly #turnOf: Map<string, string>;
  /** Message → its reply, while it is open. */
  readonly #open = new Map<string, string>();
  #newest: string | undefined; // the message that began last, open or not
  #turn: string | undefined; // the run's turn, open or closed
  #outcome: AgOutcome["type"] | "open" | undefined;
  /** The usage of the run's replies so far; undefined once one of them reported none. */
  #usage: AgUsage | undefined;
  #counted = 0;
  readonly #uncounted = new Set<string>(); // replies that have begun
  #latest: string | undefined; // the newest reply
  #done: TurnDoneFields | undefined; // how the newest reply ended, when it ended well
  #looksLast = false;
  #hostError = false;
  #turns = 0;

  constructor(guesses: boolean, turnOf: Map<string, string>) {
    super();
    this.#guesses = guesses;
    this.#turnOf = turnOf;
  }

  /** The id of the run's turn, while it is open. */
  get openRun(): string | undefined {
    return this.#outcome === "open" ? this.#turn : undefined;
  }
  /** How many turns of runs have begun. */
  get turns(): number {
    return this.#turns;
  }
  /** Whether something can still be put into a reply's turn. A nested turn is in no list here, and says so itself. */
  takes(reply: string): boolean {
    const turn = this.#turnOf.get(reply);
    return turn === undefined || turn === this.openRun;
  }
  /** The run's turn has closed as paused, and nothing has begun since. */
  get hasPaused(): boolean {
    return this.#outcome === "paused";
  }
  /** The run's turn has closed as an error or as cut off, and nothing has begun since. */
  get hasFailed(): boolean {
    return this.#outcome === "error" || this.#outcome === "aborted";
  }
  /** The app has reported the run's error, and nothing has begun since. */
  get hasHostError(): boolean {
    return this.#hostError;
  }
  #wire(id: string): string {
    return this.#turnOf.get(id) ?? id;
  }

  /** Something needs the run's turn: a reply, a result or an error. The first one names the turn. */
  override openTurn(id: string, threadId: string): void {
    if (this.openRun === undefined) {
      this.#turn = id;
      this.#outcome = "open";
      this.#turns++;
      this.#hostError = false;
      this.#usage = undefined;
      this.#counted = 0;
      this.#uncounted.clear();
      this.#done = undefined;
      this.#looksLast = false;
      super.openTurn(id, threadId);
    }
    this.#turnOf.set(id, this.#turn ?? id);
  }

  /** The model begins a reply. */
  beginReply(reply: string): void {
    this.#latest = reply;
    this.#done = undefined;
    this.#looksLast = false;
    this.#uncounted.add(reply);
  }

  /** What {@link looksLast} said of a reply. */
  note(reply: string, isLast: boolean): void {
    if (reply === this.#latest) this.#looksLast = isLast;
  }

  /** A person is asked: no reply so far is the last one. */
  waitsForPerson(): void {
    this.#looksLast = false;
  }

  /** A reply is whole, with the results of its calls. Its message has ended. */
  sealReply(reply: string, fields: TurnDoneFields): void {
    this.count(reply, fields.usage);
    if (reply === this.#latest) this.#done = fields;
  }

  count(reply: string, usage: AgUsage | undefined): void {
    if (!this.#uncounted.delete(reply)) return;
    this.#usage = this.#counted++ === 0 ? usage : this.#usage && addUp(this.#usage, usage);
  }

  /** The usage of all replies. With the app's report beside it, a reply that broke off is the report's to tell. */
  #total(more: AgUsage | undefined): AgUsage | undefined {
    if (more === undefined) return this.#uncounted.size === 0 ? this.#usage : undefined;
    return this.#counted === 0 ? more : this.#usage && withMore(this.#usage, more, this.#uncounted.size > 0);
  }

  /** Ends the run's turn. The usage is that of all its replies, and `more`, which the app reports beside it. */
  closeRun(fields: TurnDoneFields, more?: AgUsage): void {
    if (this.openRun === undefined) return;
    const { usage: _own, ...rest } = fields;
    const usage = this.#total(more);
    super.closeTurnDone(this.openRun, { ...rest, ...(usage !== undefined ? { usage } : {}) });
    this.#outcome = fields.outcome.type;
  }

  /** The app says that the run has returned. Nothing of it is open but its turn. */
  completeRun(result: JsonValue | undefined): void {
    if (this.#open.size > 0) return;
    this.closeRun({ finishReason: "unknown", ...this.#done, outcome: { type: "success", ...(result !== undefined ? { result } : {}) } });
  }

  /** How the newest reply ended, for a turn that closes without its word. */
  get lastDone(): TurnDoneFields | undefined {
    return this.#done;
  }

  override closeTurnDone(id: string, fields: TurnDoneFields): void {
    if (!this.#turnOf.has(id)) return super.closeTurnDone(id, fields);
    this.sealReply(id, fields);
    if (fields.outcome.type !== "success") return this.closeRun(fields);
    if (this.#guesses && this.#looksLast && this.#done !== undefined && this.#open.size === 0) this.closeRun(this.#done);
  }

  override closeTurnError(id: string, fields: TurnErrorFields): void {
    if (!this.#turnOf.has(id)) return super.closeTurnError(id, fields);
    this.failRun(fields);
  }

  /** Ends the run's turn as an error. `usage`: what the app reports beside the replies' own. */
  failRun(fields: TurnErrorFields): void {
    if (this.openRun === undefined) return;
    const { usage: more, ...rest } = fields;
    const usage = this.#total(more);
    super.closeTurnError(this.openRun, { ...rest, ...(usage !== undefined ? { usage } : {}) });
    this.#outcome = "error";
  }

  /** The app reports that the run failed. `held`: the close of a cut or blocked reply that still waited for the
   *  result of a call. Then the one close says both: how that reply ended, and the app's error. */
  closeHostError(fields: TurnErrorFields, held: TurnDoneFields | undefined): void {
    const { usage, message, code } = fields;
    if (held === undefined) this.failRun(fields);
    else this.closeRun({ ...held, outcome: { type: "error", message, ...(code !== undefined ? { code } : {}) } }, usage);
    this.#hostError = true;
  }

  /** A turn that is still open closes here as cut off: nothing can be put into it any more. */
  override flush(): ReturnType<StreamAssembler["flush"]> {
    const events = super.flush();
    if (this.openRun !== undefined) this.#outcome = "aborted";
    return events;
  }

  override openMessage(fields: Parameters<StreamAssembler["openMessage"]>[0]): void {
    this.#open.set(fields.id, fields.turnId);
    this.#newest = fields.id;
    super.openMessage({ ...fields, turnId: this.#wire(fields.turnId) });
  }
  override closeMessage(id: string, usage?: AgUsage): void {
    this.#open.delete(id);
    super.closeMessage(id, usage);
  }

  /** A result that comes after the next message has begun names the message that holds its call. */
  override toolDone(fields: Parameters<StreamAssembler["toolDone"]>[0]): void {
    if (fields.turnId === undefined) return super.toolDone(fields);
    const own = fields.messageId === undefined ? [...this.#open].find(([, reply]) => reply === fields.turnId)?.[0] : undefined;
    super.toolDone({ ...fields, ...(own !== undefined && own !== this.#newest ? { messageId: own } : {}), turnId: this.#wire(fields.turnId) });
  }
  override subagentStart(turnId: string, parentTurnId: string, links?: Parameters<StreamAssembler["subagentStart"]>[2]): void {
    super.subagentStart(turnId, this.#wire(parentTurnId), links);
  }
  override subagentDone(turnId: string, parentTurnId: string): void {
    super.subagentDone(turnId, this.#wire(parentTurnId));
  }
  override emit(event: SeqlessEvent): void {
    super.emit(event.turnId !== undefined ? { ...event, turnId: this.#wire(event.turnId) } : event);
  }
  override emitExt(vendor: string, key: string, payload: JsonValue): void {
    const named = isRec(payload) && typeof payload["forTurnId"] === "string" ? { ...(payload as { [k: string]: JsonValue }), forTurnId: this.#wire(payload["forTurnId"]) } : payload;
    super.emitExt(vendor, key, named);
  }
}
