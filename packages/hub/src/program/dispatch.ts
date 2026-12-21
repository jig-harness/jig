// Scope: the administrator's `dispatch` command: read one issue now through the
// governed source read and offer it to one enrolled host that may take it. Every reason not
// to offer it is refused by name, and nothing is recorded then.
import type { HubClock } from "../core/clock.ts";
import {
  type GithubRepository,
  type RefreshResult,
  ANOTHER_HUB,
  REGISTRY_REQUIRED,
  UNCONFIRMED,
} from "../intake/index.ts";
import type { StoredEnrollment } from "../storage/enrollment-records.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { RefusedCommand } from "./administration-input.ts";
import { hostChoice, type NoHost, offerToHost } from "./host-choice.ts";
import {
  HOLD_LABEL,
  type InTurn,
  type IssueSource,
  issueWork,
  pickupTerms,
  repoName,
  repositorySubject,
  trackerBindingMatchesRepository,
  trackerSubject,
} from "./issue-offers.ts";
import {
  bindHint,
  confirmHint,
  anotherHubHint,
  registryHint,
} from "./source-binding-commands.ts";

export interface DispatchOptions {
  readonly storage: RecoveredHubStorage;
  readonly clock: Pick<HubClock, "wallMs">;
  readonly random: (size: number) => Buffer;
  readonly source?: IssueSource | undefined;
  /** One command at a time, and none beside an offer the evaluator records: the
   * read of a second one for the same issue would end the first one's offer. */
  readonly inTurn: InTurn;
}

export interface IssueName {
  /** `owner/name` in lower case. */
  readonly repo: string;
  readonly number: string;
}

/** The command line stops waiting after 30 s. */
const READ_MS = 20_000;
/** A delivery can overtake the read that the offer rests on. */
const MAX_TRIES = 3;

const REASONS = {
  "quarantine-active": "nothing new is offered during the recovery quarantine",
  "grant-unavailable":
    "the host has not connected with its current grant; start it, then try again",
  "work-held": "the issue is held or stopped",
  "already-offered": "the issue is already offered to a host",
  "already-claimed": "a host already works on the issue",
  "work-completed": "an attempt has completed this issue",
  "publication-unsettled": "an effect of a previous attempt is unsettled",
  "already-published": "an attempt has published a pull request for this issue",
  "attempts-exhausted": "the issue has no attempts remaining",
  "stale-evidence": "the issue keeps changing; try again",
  "recovery-paused": "the repository's binding ended meanwhile",
} as const;

function refused(code: string): RefusedCommand {
  return Object.hasOwn(REASONS, code)
    ? new RefusedCommand(code, REASONS[code as keyof typeof REASONS])
    : new RefusedCommand(code, "the Hub could not record the offer now");
}

const unread = (reason: string) =>
  new RefusedCommand("source-unread", `GitHub could not be read: ${reason}`);

function checkRead(result: RefreshResult): void {
  switch (result.kind) {
    case "refreshed":
      return;
    case "absent":
      throw new RefusedCommand("not-found", "the repository has no such issue");
    case "unread":
      throw result.reason === "stale-evidence"
        ? refused(result.reason)
        : unread(result.reason);
    case "refused":
      throw refused(result.code);
  }
}

const NO_HOST: Record<NoHost, string> = {
  "no-host": "no host is enrolled",
  "outside-scope": "the grant of no enrolled host names this repository",
  "grant-unavailable": REASONS["grant-unavailable"],
  "hosts-busy": "every host that serves this repository has no free slot",
};

/** The host an offer goes to, or why none may take it now. */
function chosenHost(
  storage: RecoveredHubStorage,
  repo: string,
  nowMs: number,
  workId: string,
): StoredEnrollment {
  const chosen = hostChoice(storage, nowMs).pick(repo, undefined, workId);
  if (chosen.host) return chosen.host;
  throw new RefusedCommand(
    chosen.why,
    NO_HOST[chosen.why as NoHost] ??
      `The last offer was declined (${chosen.why}).`,
  );
}

/** What the operator does about a source that waits for them. */
const WAITS: ReadonlyMap<string, (owner: string) => string> = new Map([
  [UNCONFIRMED, confirmHint],
  [REGISTRY_REQUIRED, registryHint],
  [ANOTHER_HUB, (owner: string) => anotherHubHint(owner)],
]);

async function boundRepository(
  source: IssueSource | undefined,
  repo: string,
): Promise<{ source: IssueSource; repository: GithubRepository }> {
  const repository = source?.repositories.find(
    (configured) => repoName(configured) === repo,
  );
  if (!source || !repository)
    throw new RefusedCommand(
      "not-bound",
      "the configuration does not name this repository",
    );
  const answer = await source.scope.check(
    repositorySubject(source, repository),
    true,
  );
  if (answer.kind === "outside")
    throw new RefusedCommand(
      "not-bound",
      answer.bindings === "registry"
        ? "the registry of its owner does not bind the repository to this Hub"
        : `the repository is not bound to this Hub. ${bindHint(repo)}`,
    );
  if (answer.kind === "unavailable") {
    const hint = WAITS.get(answer.cause);
    throw hint
      ? new RefusedCommand(answer.cause, hint(repository.owner.toLowerCase()))
      : new RefusedCommand(
          "binding-unverified",
          `the binding of the repository could not be verified: ${answer.cause}`,
        );
  }
  return { source, repository };
}

export function createDispatch(options: DispatchOptions) {
  const { storage, clock, random, inTurn } = options;

  /** What the Hub knows of the issue after the read, if it may start. */
  function startable(partition: string, target: string) {
    const { watermark } = storage.captureSourceTarget({ partition, target });
    const item = storage.sourceItem(partition, target);
    if (item?.state !== "open")
      throw new RefusedCommand("closed", "the issue is not open");
    // The item keeps its last known labels when a read could not see them all.
    const { issueLabels } = item.families;
    if (!issueLabels || issueLabels.coverage === "unknown")
      throw unread("the issue's labels are not all visible");
    if (item.labels.includes(HOLD_LABEL))
      throw new RefusedCommand("held", `the issue has the label ${HOLD_LABEL}`);
    return { title: item.title, watermark };
  }

  async function offer(
    { repo, number }: IssueName,
    sourceAlreadyRead: boolean,
  ) {
    const { source, repository } = await boundRepository(options.source, repo);
    const issue = issueWork(source.forgeId, repository.repositoryId, number);
    const { partition, target } = issue.source;
    const { workId } = issue.work;
    /** Reading the issue again would end an offer or an attempt that rests on
     * it, so each read comes right after this check. */
    function checkFree() {
      const free = storage.offerObstacle(issue.work);
      if (!free.ok) throw refused(free.code);
    }

    checkFree();
    const host = chosenHost(storage, repo, clock.wallMs(), workId);
    const signal = AbortSignal.timeout(READ_MS);
    const base = await source.reader.base(repository, signal);

    for (let tries = 1; ; tries += 1) {
      checkFree();
      if (!sourceAlreadyRead)
        checkRead(
          await source.refresher.refresh(
            { partition, target },
            signal,
            "pickup",
          ),
        );
      const { title, watermark } = startable(partition, target);
      if (!base.ok) {
        const reason =
          base.failure.cause ??
          "The Hub could not read the managed base branch.";
        await storage.keepDispatchBaseRefusal(
          issue.work,
          issue.source,
          watermark,
          reason,
        );
        throw new RefusedCommand(
          repository.baseBranch === undefined
            ? "source-unread"
            : "base-unavailable",
          reason,
        );
      }
      const offerId = random(16).toString("hex");
      const offered = await storage.offerWork(
        pickupTerms(issue, host, {
          offerId,
          watermark,
          repo,
          number,
          ...base.value,
        }),
      );
      if (offered.ok)
        return {
          workId,
          offerId,
          hostId: host.hostId,
          title,
          ...base.value,
        };
      if (offered.code !== "stale-evidence" || tries === MAX_TRIES)
        throw refused(offered.code);
    }
  }

  return (issue: IssueName, sourceAlreadyRead = false) =>
    inTurn(() => offer(issue, sourceAlreadyRead));
}

export type Dispatch = ReturnType<typeof createDispatch>;

/** An explicit dispatch goes on waiting even without a pickup label. */
export async function reofferDispatches(
  options: DispatchOptions,
  source: IssueSource,
  signal: AbortSignal,
): Promise<void> {
  const { storage, clock, random } = options;
  const dispatch = createDispatch({ ...options, source });
  async function reoffer(
    previous: ReturnType<RecoveredHubStorage["declinedDispatches"]>[number],
  ) {
    const { repo, workId, target } = previous;
    if (target.targetKind !== "pickup") return;
    const repository = source.repositories.find(
      (candidate) => repoName(candidate) === repo,
    );
    if (
      !repository ||
      !hostChoice(storage, clock.wallMs()).pick(repo, undefined, workId).host
    )
      return;
    if (!(await stillBound(source, repository, workId))) return;
    let stale = false;
    await offerToHost(options, { repo, workId }, async (host, lifetimeMs) => {
      const result = await storage.reofferDispatch({
        ...host,
        previous,
        offerId: random(16).toString("hex"),
        lifetimeMs,
      });
      stale = !result.ok && result.code === "stale-evidence";
      return result;
    });
    const sourceTarget = issueWork(
      source.forgeId,
      repository.repositoryId,
      target.itemId,
    ).source;
    if (
      stale &&
      workId.startsWith(`issue:${source.forgeId}:`) &&
      storage.readUpToDate(sourceTarget)
    ) {
      // A newer source item needs the usual startability and managed base checks.
      try {
        await dispatch({ repo, number: target.itemId }, true);
      } catch (error) {
        if (!(error instanceof RefusedCommand)) throw error;
      }
    }
  }
  for (const previous of storage.declinedDispatches()) {
    if (signal.aborted) return;
    await reoffer(previous);
  }
}

async function stillBound(
  source: IssueSource,
  repository: GithubRepository,
  workId: string,
): Promise<boolean> {
  const repo = await source.scope.check(
    repositorySubject(source, repository),
    true,
  );
  if (repo.kind !== "served") return false;
  const [, tracker, namespace] = workId.split(":");
  if (tracker === source.forgeId) return namespace === repository.repositoryId;
  const linear = source.linear;
  if (
    !linear ||
    tracker !== linear.organizationId ||
    !namespace ||
    !linear.teams.some(
      ({ teamId, repository: target }) =>
        teamId === namespace && target.repositoryId === repository.repositoryId,
    )
  )
    return false;
  const bound = await source.scope.check(
    trackerSubject(tracker, namespace),
    true,
  );
  return (
    bound.kind === "served" &&
    trackerBindingMatchesRepository(
      bound.trackerBinding,
      source.forgeId,
      repository,
    )
  );
}
