/**
 * at-once.ts: what a function of the app answers, where only an answer at once counts. A promise is none; and one that
 * fails later would end the program if nobody listened.
 */
export function atOnce<T>(answer: T): T | undefined {
  if (!(answer instanceof Promise)) return answer;
  answer.catch(() => {});
  return undefined;
}
