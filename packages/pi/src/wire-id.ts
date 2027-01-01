/** Whether this package can have made the id `wire` of a call from Pi's own id `native`. */
export const isIdOf = (wire: string, native: string): boolean => (native === "" ? /^call_msg_/.test(wire) : wire === native || (wire.startsWith(`${native}~`) && /^[1-9][0-9]*$/.test(wire.slice(native.length + 1))));
