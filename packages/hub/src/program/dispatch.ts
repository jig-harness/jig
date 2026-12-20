// Scope: the administrator's `dispatch` command: read one issue now through the
// governed source read and offer it to the one enrolled host. Every reason not
// to offer it is refused by name, and nothing is recorded then.
import type { HubClock } from "../core/clock.ts";
import type { SourceSubject } from "../core/source-bindings/subjects.ts";
import {
  type GithubReader,
  type GithubRepository,
  issueTarget,
  type RefreshResult,
  type SourceRefresher,
  type SourceScope,
} from "../intake/index.ts";
import type { StoredEnrollment } from "../storage/enrollment-records.ts";
import {
  type ExclusiveTarget,
  type RecoveredHubStorage,
  trackerPartition,
} from "../storage/index.ts";
import { canonicalJson } from "../storage/records.ts";
import { RefusedCommand } from "./administration-input.ts";

/** The governed access to the configured GitHub repositories. */
export interface IssueSource {
  readonly forgeId: string;
  readonly repositories: readonly GithubRepository[];
  readonly scope: SourceScope;
  readonly refresher: Pick<SourceRefresher, "refresh">;
  readonly reader: Pick<GithubReader, "base">;
}

export interface DispatchOptions {
  readonly storage: RecoveredHubStorage;
  readonly clock: Pick<HubClock, "wallMs">;
  readonly random: (size: number) => Buffer;
  readonly source?: IssueSource;
}

export interface IssueName {
  /** `owner/name` in lower case. */
  readonly repo: string;
  readonly number: string;
}

/** The label a person puts on an issue that nothing may start. */
const HOLD_LABEL = "jig:hold";
/** An offer waits this long for the host, which asks at least every 30 s. */
const OFFER_MS = 600_000;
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
  const [host, ...others] = enrollments.filter(
    ({ role, status, grantExpiresAtMs }) =>
      role === "dispatcher" && status === "active" && grantExpiresAtMs > nowMs,
  );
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
    ({ owner, name }) => `${owner}/${name}`.toLowerCase() === repo,
  );
  if (!source || !repository)
    throw new RefusedCommand(
      "not-bound",
      "the configuration does not name this repository",
    );
  const subject: SourceSubject = {
    kind: "repository",
    forgeId: source.forgeId,
    ownerId: repository.ownerId,
    repoId: repository.repositoryId,
  };
  const answer = await source.scope.check(subject);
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
  const { storage, clock, random } = options;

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
    const { forgeId } = source;
    const { repositoryId } = repository;
    const host = onlyHost(storage.enrollments(), repo, clock.wallMs());
    const partition = trackerPartition(forgeId);
    const target = issueTarget(repositoryId, number);
    const exclusive: ExclusiveTarget = {
      kind: "tracker-assignment",
      sourceInstanceId: forgeId,
      workspaceId: repositoryId,
      itemId: number,
    };
    const work = {
      workId: `issue:${forgeId}:${repositoryId}:${number}`,
      target: canonicalJson([partition, target]),
      targets: [exclusive],
    };
    /** Reading the issue again would end an offer or an attempt that rests on
     * it, so each read comes right after this check. */
    function checkFree() {
      const free = storage.offerObstacle(work);
      if (!free.ok) throw refused(free.code);
    }

    checkFree();
    const signal = AbortSignal.timeout(READ_MS);
    const base = await source.reader.base(repository, signal);
    if (!base.ok) throw unread(base.failure.code);
    for (let tries = 1; ; tries += 1) {
      checkFree();
      checkRead(await source.refresher.refresh({ partition, target }, signal));
      const { title, watermark } = startable(partition, target);
      const offerId = random(16).toString("hex");
      const offered = await storage.offerWork({
        ...work,
        offerId,
        evidenceRevision: watermark,
        inputs: [{ partition, target, watermark }],
        hostId: host.hostId,
        boot: host.boot,
        grantRevision: host.grantRevision,
        repo,
        actionKind: "pickup",
        offered: { targetKind: "pickup", itemId: number, baseSha: base.value },
        lifetimeMs: OFFER_MS,
        publishTo: { sourceInstanceId: forgeId, repositoryId },
      });
      if (offered.ok)
        return {
          workId: work.workId,
          offerId,
          hostId: host.hostId,
          title,
          baseSha: base.value,
        };
      if (offered.code !== "stale-evidence" || tries === MAX_TRIES)
        throw refused(offered.code);
    }
  }

  let last: Promise<unknown> = Promise.resolve();
  /** One command at a time: the read of a second one for the same issue would
   * end the offer the first one has just made. */
  return function dispatch(issue: IssueName) {
    const turn = last.then(() => offer(issue));
    last = turn.catch(() => undefined);
    return turn;
  };
}

export type Dispatch = ReturnType<typeof createDispatch>;
