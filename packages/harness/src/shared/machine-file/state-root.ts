import { homedir } from "node:os";
import { join } from "node:path";

/** The directory a host keeps its dispatch state in: usage readings, walls, receipts and the state database. */
export function stateRoot(): string {
  return join(homedir(), ".local", "state", "jig", "dispatch");
}
