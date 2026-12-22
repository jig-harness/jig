/** The clone id a drive ledger names its driver's clone by. */
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { basename } from "node:path";
import { thisHost } from "../../../../../../../plugin/shared/liveness.ts";

/**
 * This clone as the ledger names it: the clone key (`clone-key.ts`, the name
 * of the clone's state directory) and, after an `@`, a label of the host the
 * clone is on, so a reader of the ledger can tell which host claims a drive.
 * The label is the first 16 characters of the host id (`liveness.ts`'s
 * `thisHost`), itself a digest of the machine's id, so the public comment
 * names no machine; a host with no id is labelled by a digest of its name.
 * The clone key alone is the identity: the label only says where it lives.
 */
export function cloneId(stateDir: string): string {
  return `${basename(stateDir)}@${hostLabel()}`;
}

/** This host's label in a ledger's clone (`cloneId`). */
export function hostLabel(): string {
  const host = thisHost();
  return host.hostId !== ""
    ? host.hostId.slice(0, 16)
    : createHash("sha256").update(hostname()).digest("hex").slice(0, 16);
}
