/**
 * Fleet-health's reads of the enrolled hub's copies of its candidate pull
 * requests: the distinct commits reviewed and the conversation comments, so
 * the run asks GitHub only for a pull request the hub does not hold whole and
 * current. Copy-only: the hub reads nothing through GitHub for these calls.
 * A pull request the hub misses is read directly by the caller; nothing here
 * drops one.
 */
import { readMachineConfig } from "../../../../dispatch/lib/machine-config.ts";
import {
  HUB_READ_TARGETS,
  type HubHeld,
  type HubReadSlot,
  type HubReadTarget,
  readSlots,
} from "../../../../dispatch/lib/hub-tick.ts";
import { heldComments } from "../../../../dispatch/lib/hub-forge-facts.ts";
import { READ_DEFERRED } from "../../../../hub/core/host-read-size.ts";
import { PULL_READ_INCOMPLETE } from "../../../../hub/core/world-operations.ts";
import { callHub, type HubTarget } from "../../../../hub/host/client.ts";
import { readHubCredentials } from "../../../../hub/host/credentials.ts";
import { isRecord } from "../../../../shared/guards.ts";
import { currentMs, parseMs } from "../../../../shared/time.ts";
import type { RestSpendGate } from "./fleet-health-budget.ts";
import type { PrListing } from "./fleet-health-sources.ts";

/** Targets per call: well under the hub's per-call limit, to stay under its 1 MiB answer. */
const BATCH = Math.min(25, HUB_READ_TARGETS);
/** `callHub` caps every call at this long whatever a caller asks for. */
const CALL_TIMEOUT_MS = 2_000;
/**
 * A copy is trusted as current only when confirmed this long after the pull
 * request's last update: GitHub's `updatedAt` is truncated to the second, and
 * the hub's clock may differ from GitHub's.
 */
const MARGIN_MS = 5_000;
/**
 * A drive's ledger is edited in place, and an edit need not move the pull
 * request's `updatedAt`, so an open pull request's copy must also have been
 * confirmed this recently (the dispatcher keeps active ones fresher).
 */
export const OPEN_BOUND_MS = 600_000;

/** What the hub's copy of one pull request answers for fleet-health; `null` for a part it does not hold. */
export interface HeldPull {
  reviewedHeads: number | null;
  comments: Record<string, unknown>[] | null;
}

export interface HeldPulls {
  held: Map<number, HeldPull>;
  /** Why the hub could not be read (one line), `null` when every call answered. */
  unavailable: string | null;
}

export interface HubReader {
  target: HubTarget;
  credential: string;
  /** `owner/name`, lower case. */
  repository: string;
}

type HubCall = typeof callHub;

/** Distinct commits the review facts name; `null` when a copy was written before it kept the commit. */
function reviewedHeadsOf(copy: HubHeld): number | null {
  const commits = new Set<string | null>();
  for (const [name, entry] of Object.entries(copy.facts)) {
    if (!name.startsWith("review:") || entry.value === null) continue;
    const value = entry.value;
    if (!isRecord(value) || !("commit" in value)) return null;
    const commit = value.commit;
    if (commit !== null && typeof commit !== "string") return null;
    commits.add(commit);
  }
  return commits.size;
}

/**
 * What the hub's `copy` serves for the pull request `listing` names, or
 * `null` when the copy is not whole and current: confirmed clear of the pull
 * request's last update (`MARGIN_MS`) and, for an open one, within
 * `OPEN_BOUND_MS`, it holds every review and comment the pull request had.
 */
export function heldPull(
  copy: HubHeld,
  listing: PrListing,
  nowMs: number = currentMs(),
): HeldPull | null {
  if (copy.facts[PULL_READ_INCOMPLETE]?.value !== false) return null;
  if (copy.confirmedAt === null) return null;
  if (copy.confirmedAt < parseMs(listing.updatedAt) + MARGIN_MS) return null;
  if (listing.state === "OPEN" && copy.confirmedAt < nowMs - OPEN_BOUND_MS)
    return null;
  return { reviewedHeads: reviewedHeadsOf(copy), comments: heldComments(copy) };
}

/** This host's hub, when it is enrolled with usable credentials; else why it is not (a missing enrollment is normal). */
export function hubReader(
  repository: string,
):
  | { reader: HubReader; notice?: undefined }
  | { reader: null; notice: string } {
  const machine = readMachineConfig();
  if (!machine.ok)
    return {
      reader: null,
      notice: `the machine file is unreadable (${machine.failure.reason})`,
    };
  const hub = machine.value?.hub;
  if (hub === undefined)
    return { reader: null, notice: "this host is not enrolled with a hub" };
  const credentials = readHubCredentials();
  if (!credentials.ok)
    return {
      reader: null,
      notice: `the hub credentials are unreadable (${credentials.failure.reason})`,
    };
  const held = credentials.value;
  if (held !== null && held.expiresAt <= currentMs())
    return { reader: null, notice: "the host's hub credential has expired" };
  if (
    held === null ||
    held.url !== hub.url ||
    held.fingerprint !== hub.fingerprint
  )
    return {
      reader: null,
      notice: "the host's hub credentials do not match its enrollment",
    };
  return {
    reader: {
      target: { url: hub.url, fingerprint: hub.fingerprint },
      credential: held.credential,
      repository: repository.toLowerCase(),
    },
  };
}

interface Round {
  /** The listings still to ask about, with their slot once answered. */
  slots: Map<number, HubReadSlot>;
  unavailable: string | null;
}

/** Ask the hub about `listings` in batches, recording each answered slot; stops at the first failed call. */
async function askAll(
  reader: HubReader,
  listings: readonly PrListing[],
  round: Round,
  signal: AbortSignal | undefined,
  call: HubCall,
): Promise<void> {
  for (let at = 0; at < listings.length; at += BATCH) {
    if (signal?.aborted === true || round.unavailable !== null) return;
    const batch = listings.slice(at, at + BATCH);
    const targets: HubReadTarget[] = batch.map((l) => ({
      kind: "pull",
      repository: reader.repository,
      pull: l.number,
    }));
    const answer = await call<unknown>(
      reader.target,
      "read",
      { targets, notOlderThan: 0, copyOnly: true },
      {
        credential: reader.credential,
        timeoutMs: CALL_TIMEOUT_MS,
        ...(signal === undefined ? {} : { signal }),
        readRepository: reader.repository,
      },
    );
    const slots = answer.ok
      ? readSlots(answer.value.body, targets.length, 0)
      : null;
    if (slots === null) {
      round.unavailable = answer.ok
        ? "the hub's answer did not read"
        : `${answer.failure.code}: ${answer.failure.reason}`;
      return;
    }
    batch.forEach((l, i) => {
      round.slots.set(l.number, slots[i] ?? null);
    });
  }
}

/**
 * The hub's copy of each of `listings`, for the pull requests it holds whole
 * and current. A copy the hub deferred is asked once more; an oversized one,
 * or one still deferred, is not held. After a failed call the hub is not
 * called again in this run.
 */
export async function readHeldPulls(
  reader: HubReader,
  listings: readonly PrListing[],
  signal?: AbortSignal,
  call: HubCall = callHub,
  nowMs: number = currentMs(),
): Promise<HeldPulls> {
  const round: Round = { slots: new Map(), unavailable: null };
  await askAll(reader, listings, round, signal, call);
  const deferred = listings.filter(
    (l) => round.slots.get(l.number) === READ_DEFERRED,
  );
  if (deferred.length > 0) await askAll(reader, deferred, round, signal, call);
  const held = new Map<number, HeldPull>();
  for (const l of listings) {
    const slot = round.slots.get(l.number);
    if (slot === undefined || slot === null || typeof slot === "string")
      continue;
    const pull = heldPull(slot, l, nowMs);
    if (pull !== null) held.set(l.number, pull);
  }
  return { held, unavailable: round.unavailable };
}

export interface HeldSource {
  /** The enrolled hub's copies of the listed PRs, when this host has one. */
  heldPulls?(
    listings: readonly PrListing[],
    signal?: AbortSignal,
  ): Promise<HeldPulls>;
  signal?: AbortSignal;
}

/** The hub's copies of a run's pull requests, when this host is enrolled with a hub; nothing otherwise. */
export function hubDeps(
  repository: string,
  note: (msg: string) => void,
): Pick<HeldSource, "heldPulls"> {
  const { reader, notice } = hubReader(repository);
  if (reader === null) {
    note(`fleet-health: no hub reads (${notice})`);
    return {};
  }
  return {
    heldPulls: (listings, signal) => readHeldPulls(reader, listings, signal),
  };
}

/** What a run reads of each pull request: the hub's copy where it holds one, else GitHub. */
export interface PrReads {
  /**
   * The distinct reviewed commits of `pr`. `gate` charges the GitHub
   * fallback's requests against the run's spend reserve; a hub copy costs
   * no REST and charges nothing.
   */
  reviewedHeads(pr: number, gate?: RestSpendGate): Promise<number | null>;
  /** The hub's comment listing for `pr`, when it holds one whole. */
  comments(pr: number): readonly unknown[] | undefined;
  /**
   * How many pull requests a hub copy has served a part of (reviewed
   * commits, comments) so far: the run's report words the lower bound a
   * copy's confirmation bound leaves.
   */
  servedCount(): number;
}

/** The run's reads; a caveat is added to `caveats` when the hub could not be read. */
export async function heldFor(
  deps: HeldSource & {
    reviewedHeads(pr: number, gate?: RestSpendGate): Promise<number | null>;
  },
  listings: readonly PrListing[],
  aborted: boolean,
  caveats: string[],
): Promise<PrReads> {
  const answer =
    aborted || deps.heldPulls === undefined
      ? undefined
      : await deps.heldPulls(listings, deps.signal);
  if (answer?.unavailable != null && deps.signal?.aborted !== true)
    caveats.push(
      `the hub could not be read (${answer.unavailable}), so the pull requests it did not answer were read on GitHub`,
    );
  const held = answer?.held ?? new Map<number, HeldPull>();
  const served = new Set<number>();
  return {
    reviewedHeads: async (pr, gate) => {
      const copy = held.get(pr)?.reviewedHeads;
      if (copy !== null && copy !== undefined) {
        served.add(pr);
        return copy;
      }
      return await deps.reviewedHeads(pr, gate);
    },
    comments: (pr) => {
      const copy = held.get(pr)?.comments;
      if (copy !== null && copy !== undefined) {
        served.add(pr);
        return copy;
      }
      return undefined;
    },
    servedCount: () => served.size,
  };
}

/**
 * The report's caveat for the figures hub copies served, `null` when no copy
 * served anything: a copy is confirmed past the pull request's last update —
 * and, while it is open, within `OPEN_BOUND_MS` — but a ledger edit in place
 * need not move `updatedAt`, so an edit after the copy's confirmation is not
 * seen in it, and the counts it served are lower bounds.
 */
export function hubCopiesCaveat(servedCount: number): string | null {
  if (servedCount <= 0) return null;
  return `Reviewed-head and re-arm counts are LOWER BOUNDS for the ${servedCount} pull request(s) the hub's copy served: a copy is confirmed past the pull request's last update (and within ${
    OPEN_BOUND_MS / 60_000
  } minutes while it is open), but a review or an in-place ledger edit after that confirmation — which need not move the pull request's \`updatedAt\` — is not seen in the copy.`;
}
