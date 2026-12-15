/**
 * The comments each pull request carries, listed at most once per tick and
 * shared by every record the observe phase reads from them: the drive
 * ledger, the park answers, the launch claims and the follow-up markers.
 * One listing per pull request is filled through one promise, so readers
 * that ask for the same pull request at once share the one read, and a
 * listing that failed is the answer for the rest of the tick too. The
 * repository's query (`forge-batch.ts`) fills the listings of the open pull
 * requests whose comments it read in full (`seed`); every other pull
 * request's comments are listed on their own, the first time one is asked
 * for.
 *
 * Only the observe phase reads through it. Every read just before a launch
 * goes to the forge (a drive read again, a follow-up's markers read again, a
 * claim posted and read back, a claim's end), since the guards against a
 * second launch depend on what the forge says now. A write this tick makes
 * on a pull request (a claim posted, an end written, a claim released)
 * drops that pull request's listing, and tells `written`, so nothing after
 * it reads the comments as they were before it.
 */
import { coalesce } from "../../shared/outbound/coalesce.ts";
import { Defect, swallow } from "../../shared/errors.ts";
import { failed, type Outcome, ok } from "../../shared/outcome.ts";
import {
  type Deadline,
  listComments,
} from "../../shared/records/forge-claims.ts";
import {
  isPullTarget,
  type SharedOp,
  type SharedRecords,
  type SharedTarget,
} from "../../shared/records/shared.ts";
import { openSharedRecords } from "../../shared/records/shared-factory.ts";
import { currentMs } from "../../shared/time.ts";
import { isRecord } from "../../shared/guards.ts";
import { readClaim } from "../../shared/records/forge-claims.ts";
import { kindOf } from "../../shared/records/launch-claims.ts";
import { REARM_REQUEST } from "./rearm-binding.ts";
import {
  CLAIM_MARKER,
  LEDGER_MARKER,
  opensWith,
} from "../../skills/drive-pr/scripts/lib/state/ledger.ts";
import {
  repositoryAuthorTrust,
  verifyGitHubComments,
  type RepositoryAuthorTrust,
} from "../../shared/trusted-authors.ts";

/** A pull request's comments as the forge listed them, or why they did not read. */
export type Listing = Outcome<unknown[], "unreadable">;

export interface TickComments {
  /** Starts a listing without verifying author permissions. */
  prefetch?(repo: string, pr: number): Promise<Listing>;
  /** The comments of `pr` in `repo`, listed at most once this tick. */
  read(repo: string, pr: number): Promise<Listing>;
  /**
   * When the listing of `pr` began, in epoch milliseconds, or `null` when
   * none is held. A listing certifies a kept read only for a pull request
   * observation made before it began.
   */
  startedAt(repo: string, pr: number): number | null;
  /** Drop the listing of a pull request this tick wrote on. */
  forget(repo: string, pr: number): void;
  /**
   * Hold `comments` as the listing of `pr`, read in a query that began at
   * `startedAtMs`: kept only where no write this tick dropped one since the
   * query began, which the query may predate, and where no listing is held
   * yet unless `replace` is true (used when a fresher hub copy supersedes an
   * earlier query's seed).
   */
  seed(
    repo: string,
    pr: number,
    comments: unknown[],
    startedAtMs: number,
    replace?: boolean,
  ): void;
}

const keyOf = (repo: string, pr: number) => `${repo.toLowerCase()}#${pr}`;

/** Only coordination records need author permission evidence; ordinary discussion stays readable. */
function isSharedRecordComment(
  comment: unknown,
  repo: string,
  pr: number,
): boolean {
  if (!isRecord(comment)) return false;
  const body = comment.body;
  if (typeof body !== "string") return false;
  if (opensWith(body, LEDGER_MARKER) || opensWith(body, CLAIM_MARKER))
    return true;
  const target = { repo, number: pr };
  return [kindOf("drive"), kindOf("followup"), REARM_REQUEST].some(
    (kind) => readClaim(kind, body, target) !== null,
  );
}

/** Refuse a listing whose coordination record has an author that cannot be verified. */
export function checkedCoordinationListing(
  repo: string,
  pr: number,
  listing: unknown[],
): Listing {
  if (
    listing.some(
      (comment) =>
        isSharedRecordComment(comment, repo, pr) &&
        (comment as { authorRepositoryWriter?: unknown })
          .authorRepositoryWriter === null,
    )
  )
    return failed(
      "unreadable",
      "a coordination record author's repository permission could not be verified",
    );
  return ok(listing);
}

/** A tick's comment listings; `list` reads one from the forge, `written` is told of each pull request a write dropped. */
export function tickComments(
  options: {
    list?: (target: { repo: string; number: number }) => Promise<Listing>;
    written?: (repo: string, pr: number) => void;
    login?: (repo: string) => Promise<string | null>;
    trust?: (repo: string) => RepositoryAuthorTrust;
  } = {},
): TickComments {
  const list =
    options.list ?? ((target) => listComments(target, {} satisfies Deadline));
  const trustByRepo = new Map<string, RepositoryAuthorTrust>();
  const verified = new Map<string, Promise<Listing>>();
  const trust = (repo: string): RepositoryAuthorTrust => {
    const repoKey = repo.toLowerCase();
    const held = trustByRepo.get(repoKey);
    if (held !== undefined) return held;
    const created = (options.trust ?? repositoryAuthorTrust)(repo);
    trustByRepo.set(repoKey, created);
    return created;
  };
  const listings = new Map<string, Promise<Listing>>();
  const started = new Map<string, number>();
  const forgotten = new Map<string, number>();
  const raw = (repo: string, pr: number) => {
    const key = keyOf(repo, pr);
    return coalesce(listings, key, () => {
      started.set(key, currentMs());
      return list({ repo, number: pr });
    });
  };
  return {
    prefetch: raw,
    read(repo, pr) {
      const key = keyOf(repo, pr);
      return coalesce(verified, key, async () => {
        const reading = await raw(repo, pr);
        if (!reading.ok) return reading;
        const login = await options.login?.(repo).catch((error) => {
          swallow(error, "the tick could not verify the repository credential");
          return null;
        });
        const value = await verifyGitHubComments(
          reading.value,
          trust(repo),
          (comment) => isSharedRecordComment(comment, repo, pr),
          login,
        );
        return checkedCoordinationListing(repo, pr, value);
      });
    },
    startedAt(repo, pr) {
      return started.get(keyOf(repo, pr)) ?? null;
    },
    forget(repo, pr) {
      listings.delete(keyOf(repo, pr));
      started.delete(keyOf(repo, pr));
      // A permission may have changed since it was kept: ask again, and drop
      // every listing of the repository that was verified with the old answers.
      const repoKey = repo.toLowerCase();
      trustByRepo.delete(repoKey);
      for (const key of verified.keys())
        if (key.startsWith(`${repoKey}#`)) verified.delete(key);
      forgotten.set(keyOf(repo, pr), currentMs());
      options.written?.(repo, pr);
    },
    seed(repo, pr, comments, startedAtMs, replace = false) {
      const key = keyOf(repo, pr);
      if (
        (!replace && listings.has(key)) ||
        (forgotten.get(key) ?? -1) >= startedAtMs
      )
        return;
      verified.delete(key);
      started.set(key, startedAtMs);
      listings.set(key, Promise.resolve({ ok: true, value: comments }));
    },
  };
}

/**
 * The shared records as the observe phase reads them: `list` and
 * `listRepository` from the tick's listings, as `records` would read them,
 * each read reported to `note`; everything else is `records`' own.
 */
export function listingReader(
  records: SharedRecords,
  comments: TickComments,
  self: string | null,
  note: (op: SharedOp) => void,
): SharedRecords {
  const opened = openSharedRecords(records.medium, {
    login: self,
    record: note,
    readComments: (target) => comments.read(target.repo, target.pr),
  });
  if (!opened.ok) throw new Defect(opened.failure.reason);
  return {
    ...records,
    list: opened.value.list,
    listRepository: opened.value.listRepository,
  };
}

/** The shared records with every write dropping its pull request's listing, whatever the write's answer. */
export function forgettingWrites(
  records: SharedRecords,
  comments: TickComments,
): SharedRecords {
  const after = async <T>(target: SharedTarget, write: Promise<T>) => {
    try {
      return await write;
    } finally {
      if (isPullTarget(target)) comments.forget(target.repo, target.pr);
    }
  };
  return {
    ...records,
    claim: (target, draft, rule) =>
      after(target, records.claim(target, draft, rule)),
    end: (target, stage, own, ended, host) =>
      after(target, records.end(target, stage, own, ended, host)),
    release: (target, own, within) =>
      after(target, records.release(target, own, within)),
  };
}
