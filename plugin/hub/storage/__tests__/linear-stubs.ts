/** A world reader's Linear queue-row reads for tests that serve no Linear queue: every one empty. */
import { ok } from "../../../shared/outcome.ts";
import type { WorldReader } from "../../core/world-reader.ts";

export const NO_LINEAR_ROWS: Pick<WorldReader, "rows" | "states" | "teams"> = {
  rows: async () => ok({ writes: [], next: null }),
  states: async () => ok({}),
  teams: async () => ok([]),
};
