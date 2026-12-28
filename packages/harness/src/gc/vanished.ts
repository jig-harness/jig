/** Resources and their entries can be deleted by their owner while gc reads them. */
import { errnoCode } from "../../../../plugin/shared/errors.ts";
import type { Proof } from "./types.ts";

/** What `read` returns, or null when the path it reads no longer exists; any other error is thrown. */
export function unlessVanished<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  }
}
/** The proof of a resource whose root was deleted after the inventory listed it. */
export function goneProof(what: string): Proof {
  return { state: "gone", reason: `${what} no longer exists` };
}
