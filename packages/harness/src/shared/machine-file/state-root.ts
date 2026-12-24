import { jigStatePath } from "../../../../../plugin/shared/state-dir.ts";

/** The directory a host keeps its dispatch state in: usage readings, walls, receipts and the state database. */
export function stateRoot(): string {
  return jigStatePath("dispatch");
}
