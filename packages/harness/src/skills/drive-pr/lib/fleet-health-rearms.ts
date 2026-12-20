/** Forge-backed re-arm history; a missing ledger differs from an unreadable one. */
import { ghRepoEnvFor } from "../../../../../../plugin/shared/gh-repo-env.ts";
import {
  type RepositoryAuthorTrust,
  readGitHubRepositoryLogin,
  repositoryAuthorTrust,
} from "../../../../../../plugin/shared/trusted-authors.ts";
import {
  BudgetError,
  type RestSpendGate,
  type RestSpendReservation,
} from "./fleet-health-budget.ts";
import { pageRows, type RestGet, restGet } from "./fleet-health-reads.ts";
import { heldLedgerSnapshot } from "./state/ledger-forge.ts";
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
 * listing the hub already holds; without it the pull request's comments are
 * read from the forge, one page at a time. One author trust serves the whole
 * run, so a login whose permission was asked for one pull request is not
 * asked again for the next.
 *
 * `gate`, when the caller runs under a spend reserve, charges every request
 * the read starts before it is sent — the forge login (once a run), each
 * comment page, and each permission lookup a ledger or claim author needs —
 * and a refused charge stops the read as a `BudgetError`, so a pull request
 * the floor stops is marked failed rather than reported as an unreadable
 * ledger.
 */
export type RearmReader = (
  pr: number,
  signal?: AbortSignal,
  held?: readonly unknown[],
  gate?: RestSpendGate,
) => Promise<string[] | string>;

const DEADLINE = "the collector deadline passed";

const withSignal = (signal: AbortSignal | undefined) =>
  signal === undefined ? {} : { signal };

/**
 * Charge one request against the run's spend gate, stopping the read when
 * the floor would be spent. `null` when there is no gate to charge.
 */
async function chargeOne(
  gate: RestSpendGate | undefined,
): Promise<RestSpendReservation | null> {
  if (gate === undefined) return null;
  const charge = await gate.charge(1);
  if (typeof charge === "string") throw new BudgetError(charge);
  return charge;
}

/**
 * The pull request's comments, one charged page at a time: a paginated
 * shared reader spends pages no single charge can see, so the run reads the
 * listing itself and every page is charged against its reserve before it is
 * asked for, exactly as the sensor's own listings are. Each page is a
 * conditional request (`fleet-health-reads.ts`), so a page unchanged since an
 * earlier run costs no primary rate limit. A short page ends the walk.
 */
async function commentPages(
  pr: number,
  repo: string,
  signal: AbortSignal | undefined,
  gate: RestSpendGate | undefined,
  get: RestGet,
): Promise<unknown[][] | string> {
  const pages: unknown[][] = [];
  for (let page = 1; ; page++) {
    if (signal?.aborted) return DEADLINE;
    const charge = await chargeOne(gate);
    const r = await get(
      `repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`,
      { repository: repo, env: ghRepoEnvFor(repo) },
    );
    charge?.settled();
    const rows = pageRows(r);
    if (typeof rows === "string")
      return `the comments could not be read (${rows})`;
    pages.push(rows);
    if (rows.length < 100) return pages;
  }
}

/** `get` is the conditional page read; drive-pr's bounded transport and fleet-health's cache unless a test injects its own. */
export function forgeRearmReader(
  repo: string,
  get: RestGet = restGet(),
): RearmReader {
  let login: Promise<string | null> | undefined;
  let trust: RepositoryAuthorTrust | undefined;
  /** The run's spend gate; one reserve serves a run, so each call sets the same one. */
  let gate: RestSpendGate | undefined;
  return async (pr, signal, held, spend) => {
    if (spend !== undefined) gate = spend;
    if (signal?.aborted) return DEADLINE;
    login ??= (async () => {
      // One charged request for the run's whole identity read; the charge
      // settles when the read returns, and the memo survives only a
      // successful one so a floor the probe can lift does not stop every
      // later pull request's ledger read for good.
      const charge = await chargeOne(gate);
      try {
        return await readGitHubRepositoryLogin(repo, withSignal(signal));
      } finally {
        charge?.settled();
      }
    })();
    login.catch(() => {
      login = undefined;
    });
    const selfLogin = await login;
    if (signal?.aborted) return DEADLINE;
    if (selfLogin === null) return "the forge login could not be resolved";
    trust ??= repositoryAuthorTrust(repo, {
      ...withSignal(signal),
      ...(gate === undefined
        ? {}
        : {
            // Each permission lookup is charged before it is sent — never a
            // cached answer — and its charge settles once the request has
            // ended, the subprocess dead, sent or never sent.
            beforeRequest: async () => {
              const charge = await chargeOne(gate);
              return charge === null ? undefined : () => charge.settled();
            },
          }),
    });
    const listing =
      held === undefined
        ? await commentPages(pr, repo, signal, gate, get)
        : held;
    if (typeof listing === "string") return listing;
    return rearmsFromSnapshot(
      await heldLedgerSnapshot(listing.flat(), selfLogin, repo, trust, signal),
    );
  };
}

/** Preserve an I/O dependency's diagnostic if it throws rather than returning one. */
export async function readRearmsWithReason(
  read: (
    pr: number,
    signal?: AbortSignal,
    held?: readonly unknown[],
    gate?: RestSpendGate,
  ) => Promise<string[] | string | null>,
  pr: number,
  signal?: AbortSignal,
  held?: readonly unknown[],
  gate?: RestSpendGate,
): Promise<string[] | string> {
  try {
    return (
      (await read(pr, signal, held, gate)) ??
      "the forge ledger history could not be established"
    );
  } catch (error) {
    // A spend-floor stop is a stop of the run's reading, not a diagnostic of
    // the ledger: it travels to the caller, which marks the pull request
    // the floor stopped.
    if (error instanceof BudgetError) throw error;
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
