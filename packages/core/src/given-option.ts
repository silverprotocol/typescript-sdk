/** Whether the object or its class has the member. What a library puts on `Object.prototype` is no word of the app's. */
const isGiven = (options: object, name: string): boolean => {
  for (let at: object | null = options; at !== null && at !== Object.prototype; at = Reflect.getPrototypeOf(at)) if (Object.hasOwn(at, name)) return true;
  return false;
};

/** The value of an option that the app gave. */
export const givenOption = (options: object | undefined, name: string): unknown => (options !== undefined && options !== null && isGiven(options, name) ? Reflect.get(options, name) : undefined);
