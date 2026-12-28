/** own-file.ts: the files Claude Code writes about its own work, found by their names in a text. */
const isWord = (c: number): boolean => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95;
const isSlash = (c: number): boolean => c === 47 || c === 92;
const SESSION = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** Whether one of the names in `text` that end in `ending` is `own`: its place is given, from its first sign to the ending. */
function endsAName(text: string, ending: string, own: (start: number, end: number) => boolean): boolean {
  for (let end = text.indexOf(ending); end !== -1; end = text.indexOf(ending, end + 1)) {
    if (isWord(text.charCodeAt(end + ending.length))) continue;
    let start = end;
    while (start > 0 && (isWord(text.charCodeAt(start - 1)) || text.charCodeAt(start - 1) === 45)) start--;
    if (start < end && own(start, end)) return true;
  }
  return false;
}
/**
 * Whether a text names a file that Claude Code writes about its own work: the output of a task (`tasks/<id>.output`) or
 * the record of a session or a subagent (`<session>.jsonl`, `agent-<id>.jsonl`). They hold the reason of a failed
 * request, and Claude Code tells the model where the first of them are. The text is searched for the endings and read back
 * from there, no sign twice. A pattern for the whole name takes a time that grows with the square of a text's length,
 * in some versions of Node only.
 */
export function namesOwnFile(text: string): boolean {
  const isTask = (start: number): boolean => {
    let at = start;
    while (at > 0 && isSlash(text.charCodeAt(at - 1))) at--;
    return at < start && at > 5 && text.startsWith("tasks", at - 5) && isSlash(text.charCodeAt(at - 6));
  };
  const isRecord = (start: number, end: number): boolean => {
    const name = text.slice(start, end);
    for (let at = name.indexOf("agent-"); at !== -1 && at + 6 < name.length; at = name.indexOf("agent-", at + 1)) if (at === 0 || name[at - 1] === "-") return true;
    const session = name.slice(-36);
    return SESSION.test(session) && (name.length === 36 || name[name.length - 37] === "-");
  };
  return endsAName(text, ".output", isTask) || endsAName(text, ".jsonl", isRecord);
}
