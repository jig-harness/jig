// Scope: the administrator's `take-over` command: read one pull request now
// through the governed source read and record that this Hub looks after it from
// then on. Every reason not to is refused by name, and nothing is recorded then.
import type { HubClock } from "../core/clock.ts";
import type { GithubRepository, RefreshResult } from "../intake/index.ts";
import type {
  RecoveredHubStorage,
  TakeoverAnswer,
  TakeoverRefusal,
} from "../storage/index.ts";
import { pullItem } from "../storage/source-facts.ts";
import { repoPartition } from "../storage/records.ts";
import { RefusedCommand } from "./administration-input.ts";
import {
  boundRepository,
  type IssueName,
  MAX_TRIES,
  NO_HOST,
  READ_MS,
} from "./dispatch.ts";
import { hostChoice, type NoHost } from "./host-choice.ts";
import type { IssueSource } from "./issue-offers.ts";

export interface TakeOverOptions {
  readonly storage: RecoveredHubStorage;
  readonly clock: Pick<HubClock, "wallMs">;
  readonly source?: IssueSource | undefined;
}

export interface TakeOverRequest extends IssueName {
  /** A number in the same repository, or a tracker key. */
  readonly issue?: string;
  readonly actor: string;
}

const REFUSALS: Record<TakeoverRefusal, string> = {
  closed: "the pull request is not open",
  fork: "its branch is not in this repository, and Jig pushes to no fork",
  "base-branch": "its branch is one that other work is merged into",
  "other-base":
    "it goes into another branch than the managed one; change its base first",
  "own-pull": "this Hub opened it and looks after it already",
  "issue-unknown":
    "the Hub knows no such issue in the repository of the pull request",
  "several-issues": "several issues may be behind it; name one with --issue",
  "issues-unread":
    "GitHub did not list everything that it closes, so work on one of those issues may run; try again, or let it close fewer issues",
  "already-claimed":
    "a host of this Hub works on it, on its branch or on the issue behind it",
  "publication-unsettled":
    "nobody knows yet how an earlier write of this Hub for it ended",
  "earlier-line-driven":
    "the earlier dispatcher drives it, or its record of that cannot be read; stop that drive first",
  "earlier-line-asked":
    "a label asks the earlier dispatcher to drive it; remove the label first",
  "earlier-line-unread":
    "it has too many comments to know whether the earlier dispatcher drives it",
};

const STORAGE: Readonly<Record<string, string>> = {
  "quarantine-active": "nothing new is admitted during the recovery quarantine",
  "stale-evidence": "the pull request keeps changing; try again",
  "recovery-paused": "the repository's binding ended meanwhile",
  "missing-partition": "the Hub has not read this repository yet; try again",
};

function refusal(
  answer: Extract<TakeoverAnswer, { refused: unknown }>,
): RefusedCommand {
  const { refused, issues = [] } = answer;
  const named = issues.length ? ` (${issues.join(", ")})` : "";
  return new RefusedCommand(refused, `${REFUSALS[refused]}${named}`);
}

const notRecorded = (code: string) =>
  new RefusedCommand(
    code,
    STORAGE[code] ?? "the Hub could not record the takeover now",
  );

const unread = (reason: string) =>
  new RefusedCommand("source-unread", `GitHub could not be read: ${reason}`);

/** Whether the read is there to decide on. A newer delivery asks for another. */
function readAgain(result: RefreshResult): boolean {
  switch (result.kind) {
    case "refreshed":
      return false;
    case "absent":
      throw new RefusedCommand(
        "not-found",
        "the repository has no such pull request",
      );
    case "unread":
      if (result.reason === "stale-evidence") return true;
      throw unread(result.reason);
    case "refused":
      if (result.code === "stale-evidence") return true;
      throw notRecorded(result.code);
  }
}

/** Where changes of the repository go, and its default branch. */
async function basesOf(
  { reader }: IssueSource,
  repository: GithubRepository,
  signal: AbortSignal,
) {
  const { baseBranch, ...bare } = repository;
  const found = await reader.base(bare, signal);
  if (!found.ok)
    throw unread(
      found.failure.cause ?? "the Hub could not read the default branch",
    );
  const defaultBranch = found.value.baseBranch;
  return { defaultBranch, baseBranch: baseBranch ?? defaultBranch };
}

export function createTakeOver({ storage, clock, source }: TakeOverOptions) {
  /** Why nobody would work on it yet. The takeover holds all the same. */
  function waitsFor(repo: string) {
    const chosen = hostChoice(storage, clock.wallMs()).pick(
      repo,
      undefined,
      undefined,
      true,
    );
    return chosen.host || chosen.why === "hosts-busy"
      ? {}
      : { waitsFor: NO_HOST[chosen.why as NoHost] ?? chosen.why };
  }

  return async ({ repo, number, issue, actor }: TakeOverRequest) => {
    const { source: bound, repository } = await boundRepository(source, repo);
    const { forgeId } = bound;
    const { repositoryId } = repository;
    const signal = AbortSignal.timeout(READ_MS);
    const bases = await basesOf(bound, repository, signal);
    const target = {
      partition: repoPartition(forgeId, repositoryId),
      target: pullItem(Number(number)),
    };
    for (let tries = 1; ; tries += 1) {
      const again = readAgain(
        await bound.refresher.refresh(target, signal, "pickup"),
      );
      const decided = again
        ? ({ ok: false, code: "stale-evidence" } as const)
        : await storage.takeOverPull({
            forgeId,
            repositoryId,
            number: Number(number),
            repo,
            actor,
            ...bases,
            ...(issue === undefined ? {} : { issue }),
          });
      if (decided.ok) {
        if ("refused" in decided.value) throw refusal(decided.value);
        const { branch, issue: behind } = decided.value.taken;
        return {
          workId: `pull:${forgeId}:${repositoryId}:${number}`,
          issue: behind,
          branch,
          recorded: decided.changed,
          ...waitsFor(repo),
        };
      }
      if (decided.code !== "stale-evidence" || tries === MAX_TRIES)
        throw notRecorded(decided.code);
    }
  };
}

export type TakeOver = ReturnType<typeof createTakeOver>;
