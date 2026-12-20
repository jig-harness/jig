// Scope: the administrator's `dispatch` command: read one issue now through the
// governed source read and offer it to the one enrolled host. Every reason not
// to offer it is refused by name, and nothing is recorded then.
import type { HubClock } from "../core/clock.ts";
import type { GithubRepository, RefreshResult } from "../intake/index.ts";
import type { StoredEnrollment } from "../storage/enrollment-records.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { RefusedCommand } from "./administration-input.ts";
import {
  grantedHosts,
  HOLD_LABEL,
  type InTurn,
  type IssueSource,
  issueWork,
  pickupTerms,
  repoName,
  repositorySubject,
} from "./issue-offers.ts";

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

/** The host an offer goes to. One Hub serves one host for now, so which one
 * is never a choice. */
function onlyHost(
  enrollments: readonly StoredEnrollment[],
  repo: string,
  nowMs: number,
): StoredEnrollment {
  const [host, ...others] = grantedHosts(enrollments, nowMs);
  if (!host) throw new RefusedCommand("no-host", "no host is enrolled");
  if (others.length > 0)
    throw new RefusedCommand(
      "several-hosts",
      "more than one host is enrolled; revoke all but one",
    );
  if (!host.scope.repositories.includes(repo))
    throw new RefusedCommand(
      "outside-scope",
      "the grant of the enrolled host does not name this repository",
    );
  return host;
}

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
  );
  if (answer.kind === "outside")
    throw new RefusedCommand(
      "not-bound",
      "the repository is not bound to this Hub",
    );
  if (answer.kind === "unavailable")
    throw new RefusedCommand(
      "binding-unverified",
      `the binding of the repository could not be verified: ${answer.cause}`,
    );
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

  async function offer({ repo, number }: IssueName) {
    const { source, repository } = await boundRepository(options.source, repo);
    const host = onlyHost(storage.enrollments(), repo, clock.wallMs());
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
    const signal = AbortSignal.timeout(READ_MS);
    const base = await source.reader.base(repository, signal);

    for (let tries = 1; ; tries += 1) {
      checkFree();
      checkRead(await source.refresher.refresh({ partition, target }, signal));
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

  return (issue: IssueName) => inTurn(() => offer(issue));
}

export type Dispatch = ReturnType<typeof createDispatch>;
