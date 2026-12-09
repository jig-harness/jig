/** Forge-backed re-arm history; a missing ledger differs from an unreadable one. */
import {
  type RepositoryAuthorTrust,
  readGitHubRepositoryLogin,
  repositoryAuthorTrust,
} from "../../../../shared/trusted-authors.ts";
import {
  heldLedgerSnapshot,
  readLedgerSnapshot,
} from "./state/ledger-forge.ts";
import type { LedgerSnapshot } from "./state/ledger.ts";

export function rearmsFromSnapshot(
  snapshot: LedgerSnapshot | string,
): string[] | string {
  if (typeof snapshot === "string") return snapshot;
  const parsed = snapshot.canonical?.parsed;
  if (parsed === undefined)
    return snapshot.malformed.length > 0 ? "the forge ledger is malformed" : [];
  if (parsed.kind === "malformed") return parsed.reason;
  if (parsed.kind === "unknown-version")
    return `unsupported ledger version ${String(parsed.version)}`;
  if (parsed.ledger.events === undefined)
    return "the ledger predates re-arm event history";
  return parsed.ledger.events
    .filter((e) => e.kind === "rearm")
    .map((e) => e.at);
}

/**
 * Reads one pull request's re-arms from its ledger. `held` is the comment
 * listing the hub already holds; without it the forge's listing is read.
 * One author trust serves the whole run, so a login whose permission was
 * asked for one pull request is not asked again for the next.
 */
export type RearmReader = (
  pr: number,
  signal?: AbortSignal,
  held?: readonly unknown[],
) => Promise<string[] | string>;

const DEADLINE = "the collector deadline passed";

const withSignal = (signal: AbortSignal | undefined) =>
  signal === undefined ? {} : { signal };

export function forgeRearmReader(repo: string): RearmReader {
  let login: Promise<string | null> | undefined;
  let trust: RepositoryAuthorTrust | undefined;
  return async (pr, signal, held) => {
    if (signal?.aborted) return DEADLINE;
    login ??= readGitHubRepositoryLogin(repo, withSignal(signal));
    const selfLogin = await login;
    if (signal?.aborted) return DEADLINE;
    if (selfLogin === null) return "the forge login could not be resolved";
    trust ??= repositoryAuthorTrust(repo, withSignal(signal));
    return rearmsFromSnapshot(
      held === undefined
        ? await readLedgerSnapshot(String(pr), selfLogin, repo, signal, trust)
        : await heldLedgerSnapshot(held, selfLogin, repo, trust, signal),
    );
  };
}

/** Preserve an I/O dependency's diagnostic if it throws rather than returning one. */
export async function readRearmsWithReason(
  read: (
    pr: number,
    signal?: AbortSignal,
    held?: readonly unknown[],
  ) => Promise<string[] | string | null>,
  pr: number,
  signal?: AbortSignal,
  held?: readonly unknown[],
): Promise<string[] | string> {
  try {
    return (
      (await (held === undefined
        ? read(pr, signal)
        : read(pr, signal, held))) ??
      "the forge ledger history could not be established"
    );
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * The re-arm times a pull request's read answered, recording a diagnostic
 * string as that pull request's gap rather than counting it as none.
 */
export function usableRearms(
  rearms: string[] | string,
  pr: number,
  gaps: Map<number, string>,
): string[] {
  if (typeof rearms === "string") {
    gaps.set(pr, rearms);
    return [];
  }
  return rearms;
}
