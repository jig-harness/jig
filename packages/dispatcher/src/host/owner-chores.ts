// Scope: which repositories of this host have opted into the hub owner's
// chores in their `.config/jig.yaml`, and acquiring their owner leases when
// the host starts. A repository without a chore enabled gets no owner lease.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  hasOwnerChores,
  ownerChoreNames,
  parseOwnerChores,
  type OwnerChoresOptIn,
} from "@jig/protocol/owner-chores";
import {
  EnrollmentFailure,
  HubRefusal,
} from "@jig/protocol/enrollment-failure";
import type { HostConfig } from "./config.ts";
import type { HostHub, OwnerLeaseGrant } from "./hub.ts";

export interface OwnerChoreRepository {
  readonly repo: string;
  readonly optIn: OwnerChoresOptIn;
  readonly chores: readonly ("labels" | "notices" | "board")[];
}

/** Repositories of this host whose `.config/jig.yaml` opts into a chore. */
export function ownerChoreRepositories(
  config: Pick<HostConfig, "repositories">,
): readonly OwnerChoreRepository[] {
  const found: OwnerChoreRepository[] = [];
  for (const repo of Object.keys(config.repositories).sort()) {
    const clone = config.repositories[repo];
    if (clone === undefined) continue;
    let text: string;
    try {
      text = readFileSync(join(clone, ".config/jig.yaml"), "utf8");
    } catch {
      continue;
    }
    const optIn = parseOwnerChores(text);
    if (!hasOwnerChores(optIn)) continue;
    found.push({ repo, optIn, chores: ownerChoreNames(optIn) });
  }
  return found;
}

export interface OwnerLeaseAttempt {
  readonly repo: string;
  readonly chores: readonly ("labels" | "notices" | "board")[];
  readonly lease?: OwnerLeaseGrant;
  readonly refusal?: string;
}

/** Acquire the owner lease of each repository that opts into a chore. A
 * refusal leaves owner duties off for that repository while ordinary work and
 * the other repositories continue. */
export async function acquireOwnerLeases(
  config: Pick<HostConfig, "repositories">,
  hub: Pick<HostHub, "acquireOwnerLease">,
  log: (event: string, details?: object) => void = () => undefined,
): Promise<readonly OwnerLeaseAttempt[]> {
  const attempts: OwnerLeaseAttempt[] = [];
  for (const { repo, chores } of ownerChoreRepositories(config)) {
    try {
      const lease = await hub.acquireOwnerLease(repo);
      log("owner-lease-acquired", {
        repo,
        chores,
        ownerLeaseId: lease.ownerLeaseId,
        ownerGeneration: lease.ownerGeneration,
        leaseExpiresAtMs: lease.leaseExpiresAtMs,
      });
      attempts.push({ repo, chores, lease });
    } catch (error) {
      if (
        error instanceof HubRefusal ||
        (error instanceof EnrollmentFailure &&
          error.code !== "invalid-arguments")
      ) {
        const refusal = error.code;
        log("owner-lease-refused", { repo, chores, reason: refusal });
        attempts.push({ repo, chores, refusal });
        continue;
      }
      throw error;
    }
  }
  return attempts;
}
