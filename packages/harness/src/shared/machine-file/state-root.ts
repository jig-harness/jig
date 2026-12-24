import { jigStatePath } from "../../../../../plugin/shared/jig-home.ts";

/** The directory a host keeps its dispatch state in: usage readings, walls, receipts and the state database. */
export function stateRoot(): string {
  return jigStatePath("dispatch");
}
