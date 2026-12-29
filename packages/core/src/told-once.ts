/**
 * told-once.ts: how the app hears that one of its own functions failed, for the options that ask the app about a tool.
 */

/** A tool whose answer is wrong is named in the log once, and no more than so many tools. */
const MOST_WARNINGS = 20;

/** Tells `tell` of each tool once. A `tell` that fails, at once or later, costs nothing: the stream goes on. */
export function toldOnce(tell: (problem: { readonly toolName: string; readonly reason: string }) => void): (toolName: string, reason: string) => void {
  const warned = new Set<string>();
  return (toolName, reason) => {
    if (warned.has(toolName) || warned.size >= MOST_WARNINGS) return;
    warned.add(toolName);
    try {
      caught(tell({ toolName: toolName.slice(0, 100), reason }));
    } catch {
      // The app's own report failed.
    }
  };
}

/** Whether it is a promise. One that fails later would end the program if nobody listened, so somebody does. */
export function caught(value: unknown): boolean {
  if (!(value instanceof Promise)) return false;
  value.catch(() => {});
  return true;
}
