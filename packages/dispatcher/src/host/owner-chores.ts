// Scope: which repositories of this host have opted into the hub owner's
// chores on their default branch, and keeping the owner lease of each while
// the host runs. A repository without a chore enabled gets no owner lease.
import {
  hasOwnerChores,
  type OwnerChoreName,
  ownerChoreNames,
  parseOwnerChores,
  type OwnerChoresOptIn,
} from "@jig/protocol/owner-chores";
import {
  EnrollmentFailure,
  HubRefusal,
} from "@jig/protocol/enrollment-failure";
import { type HostClock, randomId } from "@jig/protocol/hub-client";
import type { HostConfig } from "./config.ts";
import { type HostHub, isDisowned, type OwnerLeaseGrant } from "./hub.ts";
import { pause } from "./lease.ts";
import { cloneGit, cloneGitBeside } from "./workspace.ts";

const CONFIG = ".config/jig.yaml";
/** Where a clone keeps the default branch as last fetched for this file. It is
 * no branch, so it disturbs nothing that is checked out. */
const DEFAULT_BRANCH = "refs/jig/default-branch";
const GIT_MS = 60_000;
const RENEW_MS = 60_000;
const FIRST_RETRY_MS = 1_000;
const MOST_RETRY_MS = 60_000;
/** When a host that may not own a repository asks again. */
const INELIGIBLE_MS = 300_000;
/** When a repository without a chore is looked at again. */
const LOOK_AGAIN_MS = 1_800_000;
/** The key of a request that got one of these can bring no lease any more. */
const KEY_SPENT = new Set(["lease-expired", "key-reused"]);

export interface OwnerChoreRepository {
  readonly repo: string;
  readonly optIn: OwnerChoresOptIn;
  readonly chores: readonly OwnerChoreName[];
}

/** Runs git in one repository's clone and returns what it printed. */
export type CloneGit = (args: readonly string[]) => Promise<string> | string;

/** What the default branch of the clone's origin opts into, as fetched now.
 * Only a branch without the file opts into nothing: whatever else keeps it from
 * being read is an error. `fetch` runs the fetch, which touches only its own
 * ref and starts no maintenance. */
export async function readOwnerChores(
  repo: string,
  git: CloneGit,
  fetch: CloneGit = git,
): Promise<OwnerChoreRepository | undefined> {
  await fetch([
    "fetch",
    "--no-tags",
    "--no-write-fetch-head",
    "--no-auto-maintenance",
    "origin",
    `+HEAD:${DEFAULT_BRANCH}`,
  ]);
  const commit = (await git(["rev-parse", "--verify", DEFAULT_BRANCH])).trim();
  const entry = await git(["ls-tree", "-z", commit, "--", CONFIG]);
  if (!entry) return undefined;
  if (!/^100(644|755) blob /.test(entry))
    throw new EnrollmentFailure(
      "invalid-arguments",
      `${CONFIG} of ${repo} is not a regular file`,
    );
  const optIn = parseOwnerChores(
    await git(["cat-file", "blob", `${commit}:${CONFIG}`]),
  );
  return hasOwnerChores(optIn)
    ? { repo, optIn, chores: ownerChoreNames(optIn) }
    : undefined;
}

type OwnerHub = Pick<HostHub, "acquireOwnerLease" | "renewOwnerLease">;
type Log = (event: string, details?: object) => void;

interface Keeping {
  readonly hub: OwnerHub;
  readonly clock: Pick<HostClock, "now">;
  readonly log: Log;
  /** Waits for some time or for the end of the signal. */
  readonly wait: typeof pause;
}

const reasonOf = (error: unknown) =>
  error instanceof HubRefusal || error instanceof EnrollmentFailure
    ? error.code
    : String(error);

/** Keep the owner lease of every repository that opts into a chore until
 * `signal` ends or the Hub takes another process for this host. Never rejects:
 * what fails is logged and tried again. */
export async function keepOwnerLeases(
  config: Pick<HostConfig, "repositories" | "git">,
  hub: OwnerHub,
  clock: Pick<HostClock, "now">,
  log: Log,
  signal: AbortSignal,
  wait = pause,
): Promise<void> {
  await Promise.all(
    Object.entries(config.repositories).map(([repo, clone]) =>
      keepOwnerLease(
        repo,
        cloneGit(config.git, clone, signal, GIT_MS),
        // A slow origin must not hold up the attempts' commands in the clone.
        cloneGitBeside(config.git, clone, signal, GIT_MS),
        { hub, clock, log, wait },
        signal,
      ),
    ),
  );
}

const newKey = () => `owner-lease:${randomId()}`;

/** The requests for one repository's lease: the key they carry, and how long to
 * wait after one that failed. */
function acquisitions(repo: string, { hub, log }: Keeping) {
  let idempotencyKey = newKey();
  let retryMs = FIRST_RETRY_MS;
  let said: string | undefined;
  return {
    async take(signal: AbortSignal): Promise<OwnerLeaseGrant> {
      const lease = await hub.acquireOwnerLease(repo, idempotencyKey, signal);
      idempotencyKey = newKey();
      retryMs = FIRST_RETRY_MS;
      said = undefined;
      return lease;
    },
    /** An answer may have been lost, so the next request keeps the key unless
     * the Hub says that it is spent. */
    waitAfter(error: unknown): number {
      const reason = reasonOf(error);
      // The same reason again and again is said once.
      if (reason !== said) log("owner-lease-waiting", { repo, reason });
      said = reason;
      if (KEY_SPENT.has(reason)) idempotencyKey = newKey();
      if (reason === "owner-ineligible") return INELIGIBLE_MS;
      const waitMs = retryMs;
      retryMs = Math.min(retryMs * 2, MOST_RETRY_MS);
      return waitMs;
    },
  };
}

/** Take one repository's lease again whenever it ends. */
async function keepOwnerLease(
  repo: string,
  git: CloneGit,
  fetch: CloneGit,
  on: Keeping,
  signal: AbortSignal,
) {
  const requests = acquisitions(repo, on);
  while (!signal.aborted)
    try {
      const opted = await readOwnerChores(repo, git, fetch);
      if (opted) await holdOwnerLease(opted, requests, on, signal);
      else await on.wait(LOOK_AGAIN_MS, signal);
    } catch (error) {
      if (signal.aborted) return;
      const waitMs = requests.waitAfter(error);
      if (isDisowned(error)) return;
      await on.wait(waitMs, signal);
    }
}

/** Take the lease and keep it until it ends. */
async function holdOwnerLease(
  { repo, chores }: OwnerChoreRepository,
  requests: ReturnType<typeof acquisitions>,
  on: Keeping,
  signal: AbortSignal,
) {
  const lease = await requests.take(signal);
  const { ownerLeaseId, ownerGeneration, leaseExpiresAtMs } = lease;
  on.log("owner-lease-acquired", {
    repo,
    chores,
    ownerLeaseId,
    ownerGeneration,
    leaseExpiresAtMs,
  });
  const reason = await untilEnded(lease, on, signal);
  if (reason) on.log("owner-lease-ended", { repo, reason });
}

/** Renew a lease until the Hub says that it ended, or it ran out unanswered.
 * Undefined when `signal` ended it. */
async function untilEnded(
  lease: OwnerLeaseGrant,
  { hub, clock, wait }: Keeping,
  signal: AbortSignal,
): Promise<string | undefined> {
  let { endsAtMs } = lease;
  let waitMs = RENEW_MS;
  for (;;) {
    await wait(waitMs, signal);
    if (signal.aborted) return undefined;
    try {
      const renewal = await hub.renewOwnerLease(lease, signal);
      if (renewal.status === "renewed") {
        ({ endsAtMs } = renewal);
        waitMs = RENEW_MS;
        continue;
      }
      if (renewal.status !== "quarantine-active") return renewal.status;
    } catch (error) {
      if (isDisowned(error)) throw error;
    }
    if (clock.now() >= endsAtMs) return "lease-expired";
    waitMs = FIRST_RETRY_MS * 5;
  }
}
