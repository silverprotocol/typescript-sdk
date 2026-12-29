/**
 * carry-all.ts: every option that carries more to a client, for the recordings:
 * they show all a package can send. What stays out by default is in each
 * package's own tests.
 */
import type { CarryOptions } from "@silverprotocol/core";

export const CARRY_ALL: CarryOptions = {
  carryErrorText: true,
  carryCost: true,
  carryAccountState: true,
  carryToolList: true,
  carrySessionSettings: true,
  carryAgentInstructions: true,
  carryDiagnostics: true,
  carrySummary: true,
};
