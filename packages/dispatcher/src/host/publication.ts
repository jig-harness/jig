// Scope: what carries out the effects of this host's attempts. The launch, the
// push, the pull request, the replies and what a follow-up writes to the tracker
// go through ONE ledger with one journal, so each is made at most once whatever
// ends this process.
import type { WorkPublicationApprovedEvent } from "@jig/protocol/contract";
import {
  EnrollmentFailure,
  HubRefusal,
} from "@jig/protocol/enrollment-failure";
import { issueSourceKind } from "@jig/protocol/source-kind";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { diskRefusal } from "../disk-refusal.ts";
import { hubEffects } from "../effects/hub.ts";
import { openEffectJournal } from "../effects/journal.ts";
import { effectLedger } from "../effects/ledger.ts";
import {
  linearClient,
  linearRoute,
  parseLinearWorkId,
} from "../publisher/linear.ts";
import { issueAuthors } from "../publisher/issue-authors.ts";
import { jiraClaimHub } from "../publisher/jira-claim-hub.ts";
import { publisherMergeCycle } from "../publisher/merge-send.ts";
import { privateFiles } from "../publisher/merge-proof.ts";
import {
  createPublisher,
  type PublisherOptions,
} from "../publisher/publish.ts";
import { GitHubRateLimited, Unanswered } from "../publisher/problem.ts";
import type { PublicationClaim } from "../publisher/proposal.ts";
import {
  openPublications,
  type Publication,
  publisherDirectory,
} from "../publisher/publications.ts";
import { keepResult } from "../publisher/recovery.ts";
import { hubResults, measuredResult } from "../publisher/results.ts";
import {
  checkTokens,
  readSettings,
  tokenUse,
  SettingsProblem,
} from "../publisher/settings.ts";
import type { HostPorts } from "./attempt.ts";
import { type Finished, moveLeftOutput, unpublishedFiles } from "./finished.ts";
import type { HostConfig } from "./config.ts";
import {
  type Grant,
  type HostHub,
  isDisowned,
  mayAnswerLater,
  type ReleaseReason,
} from "./hub.ts";
import { claimOnDisk, jiraPort, observeJiraClaim } from "./jira-port.ts";
import { jiraRefusal } from "./jira-claim.ts";
import { pause } from "./lease.ts";
import { askOpsCheck } from "./ops-check.ts";
import {
  claimLinearIssue,
  claimToUndo,
  launchBlocksClaimUndo,
  observeLinearClaim,
  undoLinearClaim,
  writtenClaim,
} from "./linear-claim.ts";
import { ProgramFailed, ToolFailed } from "./process.ts";
import {
  GitHubLimited,
  GitHubUnanswered,
  trackerReadFailure,
} from "./request-limit.ts";
import { roundOf } from "./round.ts";
import { openSlots, type Slots } from "./slot.ts";
import { measuredIn } from "./usage.ts";

/** How long the next process looks for the end of an agent whose result is
 * kept. The attempt's lease is not renewed meanwhile. */
const EXIT_MS = 30_000;
const EXIT_LOOK_MS = 1_000;

type Recovery = Omit<
  Finished,
  "answer" | "files" | "executionMeta" | "measured" | "description" | "proposed"
>;
type Held = Pick<Recovery, "offer" | "grant">;
/** Publishes what an earlier process left, and says how the lease ends when
 * that is not possible. `proposed` is told once the Hub holds the result, for
 * it renews no lease of an earlier process before. */
export type ResumePublication = (
  held: Held,
) =>
  | ((
      lease: Omit<Recovery, keyof Held> & { readonly proposed: () => void },
    ) => Promise<ReleaseReason | undefined>)
  | undefined;

type Effects = Pick<
  HostPorts,
  | "ledger"
  | "finish"
  | "asked"
  | "expects"
  | "proposed"
  | "refused"
  | "measure"
  | "refuses"
  | "conflictRefusal"
  | "discardUnfinishedAnswer"
  | "over"
  | "outlives"
  | "linear"
  | "jira"
  | "ownIssues"
  | "mergeTick"
  | "mergePrivatePaths"
  | "publicationApproved"
> & { readonly resume: ResumePublication };

/** What the publisher needs to know of a claim. */
export function claimOf({
  offer,
  grant,
}: Pick<Held, "offer" | "grant">): PublicationClaim | undefined {
  const { target } = offer;
  const { workId, attempt, leaseId, evidenceRevision, authorityGeneration } =
    grant;
  const claim = {
    workId,
    attempt,
    leaseId,
    evidenceRevision,
    authorityGeneration,
    repo: offer.repo,
  };
  if (target.targetKind === "pickup")
    return { ...claim, baseSha: target.baseSha, baseBranch: target.baseBranch };
  if (target.targetKind === "followup") {
    const { prNumber, mergeSha, baseBranch } = target;
    const { clearStateLabels, issueWorkId, pickupLabel, takenOver } = target;
    return {
      ...claim,
      baseSha: mergeSha,
      baseBranch,
      followup: {
        prNumber,
        ...(issueWorkId ? { issueWorkId } : {}),
        ...(clearStateLabels ? { clearStateLabels } : {}),
        ...(pickupLabel ? { pickupLabel } : {}),
        ...(takenOver ? { takenOver } : {}),
      },
    };
  }
  const { kind, target: pull } = roundOf(offer) ?? {};
  return (
    pull && {
      ...claim,
      baseSha: pull.headSha,
      baseBranch: pull.baseBranch,
      round: {
        prNumber: pull.prNumber,
        branch: pull.branch,
        comparisonBaseSha: pull.baseSha,
        ...(kind === "conflict.resolve" ? { merges: pull.baseSha } : {}),
        ...(pull.takenOver ? { takenOver: pull.takenOver } : {}),
      },
    }
  );
}

/** Whether the issue is another tracker's than GitHub's. */
const isElsewhere = (workId: string) =>
  !["github", undefined].includes(issueSourceKind(workId));

/** How an attempt ends whose answer holds no change to publish. An issue of
 * another tracker whose agent refused it waits for a person at the Hub. */
function endOf(
  { workId, round, followup }: PublicationClaim,
  answer: Exclude<Finished["answer"], { kind: "proposed" | "asked" }>,
) {
  if (answer.kind === "ended")
    return {
      state: "failed",
      reason: "The harness ended without an answer",
    } as const;
  const isPickup = !round && !followup;
  return {
    state: isPickup && isElsewhere(workId) ? "person" : "failed",
    reason: `${answer.code}: ${answer.reason}`,
  } as const;
}

/** With the host lock held, reclaim space for the journal and lease recovery. */
function discardInterruptedAnswers(
  slots: Slots,
  discard: (grant: Grant) => void,
) {
  for (const slot of [...slots.held(), ...slots.cleanup()]) {
    const held = slot.read();
    if (held && held.phase !== "claiming") discard(held.grant);
  }
}

function reserveAnswerRoom(
  publication: Publication,
  { workId, attempt }: Pick<PublicationClaim, "workId" | "attempt">,
  log: HostPorts["log"],
) {
  try {
    publication.expect();
  } catch (error) {
    const code = diskRefusal(error);
    if (code !== "ENOSPC" && code !== "EDQUOT") throw error;
    // The attempt can still run if the disk can take its other writes.
    log("answer-room-unavailable", { workId, attempt, code });
  }
}

/** Throws when the publisher's settings or its token cannot be used, because
 * work that nobody can publish is better not started. */
export function hostEffects(
  config: HostConfig,
  hostId: string,
  hub: HostHub,
  { now }: HostPorts["clock"],
  log: HostPorts["log"],
  sleep: PublisherOptions["sleep"] = (
    ms,
    signal = new AbortController().signal,
  ) => pause(ms, signal),
): Effects {
  const { instance: instanceId, state } = config;
  const settings = readSettings(config.publisherFile);
  checkTokens(settings);
  if (settings.dashboardApproval) hub.enablePublicationEvents();
  const decisions = new Map<string, WorkPublicationApprovedEvent>();
  const approvalWaiters = new Map<
    string,
    (event: WorkPublicationApprovedEvent) => void
  >();
  const keyOf = ({ workId, attempt }: { workId: string; attempt: number }) =>
    JSON.stringify([workId, attempt]);
  const slots = openSlots(
    join(state, `${instanceId}.attempts`),
    join(state, `${instanceId}.attempt.json`),
  );
  const publicationOf = (
    attempt: Pick<PublicationClaim, "workId" | "attempt">,
  ) => openPublications(publisherDirectory(state)).of(instanceId, attempt);
  const discardUnfinishedAnswer = (grant: Pick<Grant, "workId" | "attempt">) =>
    publicationOf(grant).discardUnfinishedAnswer();

  discardInterruptedAnswers(slots, discardUnfinishedAnswer);

  const ledger = effectLedger({
    journal: openEffectJournal(
      join(state, `${instanceId}.effects.sqlite`),
      join(state, "guard", `${instanceId}.handed-over`),
      { instanceId, hostId },
    ),
    hub: hubEffects(hub.client, hub.self),
    identity: () => ({ instanceId, hostId, ...hub.self() }),
    now,
    isolatedModels: new Set(
      (config.runners ?? []).map((runner) => runner.model),
    ),
    /** Of a launch the ledger knows itself whether it can still run. */
    async observe(effect) {
      const { request } = effect;
      if (
        request.effectKind === "tracker.write" &&
        issueSourceKind(request.workId) === "jira"
      )
        return await observeJiraClaim(
          settings,
          request,
          claimOnDisk(slots, request.leaseId)?.record ?? {},
          now,
        );
      if (
        request.effectKind === "tracker.write" &&
        request.workId.startsWith("issue:")
      )
        return await observeLinearClaim(settings, request as ClaimRequest, now);
      return request.effectKind === "git.push" ||
        request.effectKind === "forge.write" ||
        request.effectKind === "tracker.write"
        ? await publisher.observe({ request } as Published)
        : undefined;
    },
    sentText: ({ request }) =>
      request.effectKind === "forge.write"
        ? publisher.sentText({ request } as Published)
        : undefined,
    /** Only the code, because a message can quote the text. */
    onTextLost({ request: { workId, attempt } }, error) {
      const isCoded =
        error instanceof HubRefusal || error instanceof EnrollmentFailure;
      const reason = isCoded ? error.code : "unreadable-record";
      log("sent-text-unknown", { workId, attempt, reason });
    },
  });
  /** An effect whose end could not be looked for is named, and the others go
   * on. */
  async function recover() {
    for (const { effect, error } of await ledger.recover())
      if (error !== undefined) {
        const { workId, attempt, effectKind } = effect.request;
        const reason = String(error);
        log("recovery-failed", { workId, attempt, effectKind, reason });
      }
  }
  /** Whether nothing of an attempt still runs. The process that kept its result
   * may have ended before it saw the agent's session end. Nothing here waits
   * for the Hub, which hears of the end before it admits any write. */
  async function agentEnded(
    { workId, attempt }: PublicationClaim,
    signal: AbortSignal,
  ) {
    const wasLaunched = ledger
      .history(workId, attempt)
      .some(({ slot }) => slot === "launch");
    if (!wasLaunched || ledger.launchEnded(workId, attempt)) return true;
    const failed = (error: unknown) =>
      log("recovery-failed", { workId, attempt, reason: String(error) });
    const until = now() + EXIT_MS;
    while (now() < until) {
      await sleep(EXIT_LOOK_MS, signal);
      if (signal.aborted) return false;
      if (await ledger.lookForLaunchEnd(workId, attempt).catch(failed)) {
        void recover().catch(failed);
        return true;
      }
    }
    return false;
  }
  const report = hubResults(hub.client, hub.self);
  const publisher = createPublisher({
    instanceId,
    directory: publisherDirectory(state),
    settings,
    effects: {
      /** While the hub takes the agent for running, it admits nothing else of
       * the attempt. It may have been away when the agent ended. */
      async perform(lease, effect, handOver, beforeHandOver, beforeReserve) {
        const heard = () =>
          ledger
            .history(lease.workId, lease.attempt)
            .every(({ slot, reported }) => slot !== "launch" || reported);
        if (!heard()) await recover();
        return heard()
          ? await ledger.perform(
              lease,
              effect,
              handOver,
              beforeHandOver,
              beforeReserve,
            )
          : { state: "not-started", code: "hub-unreachable", reported: false };
      },
    },
    report,
    askOpsCheck: askOpsCheck(config),
    dashboardDecision: (prepared) => decisions.get(keyOf(prepared)),
    now,
    sleep,
    watchApproval(prepared, previousDecision) {
      const key = keyOf(prepared);
      const wake = new AbortController();
      const notify = ({ id, payload }: WorkPublicationApprovedEvent) => {
        if (
          id !== previousDecision &&
          payload.approvalId === prepared.id &&
          payload.digest === prepared.preview?.digest &&
          payload.expiresAtMs > now()
        )
          wake.abort();
      };
      approvalWaiters.set(key, notify);
      return {
        signal: wake.signal,
        [Symbol.dispose]() {
          if (approvalWaiters.get(key) === notify) approvalWaiters.delete(key);
        },
      };
    },
    waits: ({ workId, attempt }, cause) =>
      log("waiting", { workId, attempt, ...cause }),
    repairs: ({ workId, attempt }, reason) =>
      log("repairing-repository-copy", { workId, attempt, reason }),
  });

  const linearPort: HostPorts["linear"] = settings.linear
    ? {
        async readIssue(workId, repo, limits, options) {
          const checked = linearRoute(settings.linear, workId, repo);
          if ("refusal" in checked) throw new ProgramFailed(checked.refusal);
          const { work, org } = checked.route;
          try {
            const client = linearClient(
              work.organizationId,
              org.endpoint,
              tokenUse.of(org.tokenFile),
            );
            const read = await client.readIssue(work.teamId, work.itemId, {
              ...options,
              ...limits,
            });
            return read.issue;
          } catch (error) {
            throw trackerReadFailure(error);
          }
        },
        async undoClaim(grant, record, ended, lease) {
          const { workId, attempt } = grant;
          const tries = ledger.history(workId, attempt);
          const written = writtenClaim(record, tries);
          if (!written) return undefined;
          if (launchBlocksClaimUndo(tries, lease?.afterLaunch))
            return lease?.afterLaunch === "shutdown"
              ? "worker-exit-pending"
              : undefined;
          const traced = await claimToUndo(
            settings,
            grant,
            record,
            tries,
            lease?.afterLaunch === "shutdown",
          );
          if ("reason" in traced) {
            log("claim-left", { workId, attempt, reason: traced.reason });
            return undefined;
          }
          const left = await undoLinearClaim(
            settings,
            grant,
            traced,
            ended,
            lease?.holds,
            lease?.live,
          );
          log(left ? "claim-left" : "claim-undone", {
            workId,
            attempt,
            ...left,
          });
          return undefined;
        },
        claim: (offer, grant, signal, record, save) =>
          claimLinearIssue({
            ...(record ? { record } : {}),
            ...(save ? { save } : {}),
            settings,
            offer,
            grant,
            ledger,
            now,
            signal,
            pauseFile: config.pauseFile,
          }),
      }
    : undefined;

  /** Tell the Hub that only a person can go on with this attempt's issue.
   * `untaken` when the Hub does not take it, and `interrupted` when the signal
   * was first, so that nobody knows whether it did. */
  async function tellRefusal(
    ...[held, refused, signal]: Parameters<NonNullable<HostPorts["refused"]>>
  ): Promise<"told" | "untaken" | "interrupted"> {
    const claim = claimOf(held);
    if (!claim) return "untaken";
    const { workId, attempt, leaseId } = claim;
    const measured = measuredIn(join(config.attempts, leaseId), held.grant);
    try {
      const ended = await publisher.fail(
        { claim, signal, measured },
        endOf(claim, { kind: "refused", ...refused }),
      );
      if (!ended) return "interrupted";
      log("finished", { workId, attempt, ...ended });
      return "told";
    } catch (error) {
      // The earlier process told the Hub, in words of its own.
      if (error instanceof HubRefusal && error.code === "key-reused")
        return "told";
      // Thrown on, it would end every process that finds the slot.
      if (
        !(error instanceof HubRefusal) ||
        isDisowned(error) ||
        mayAnswerLater(error)
      )
        throw error;
      log("unpublished", { workId, attempt, reason: error.code });
      return "untaken";
    }
  }
  const jira = settings.jira
    ? jiraPort({
        ...{ settings, hubId: instanceId, ledger, slots, recover, now, log },
        hub: jiraClaimHub(hub.client, hub.self),
        async wait(ms, signal) {
          await sleep(ms, signal);
        },
        async refuse(held, reason, signal) {
          const refused = { code: "claim-not-undone", reason };
          return (await tellRefusal(held, refused, signal)) === "told";
        },
      })
    : undefined;

  const mergeTick = publisherMergeCycle(config, settings, hub, now, log);
  /** What no agent may be shown, not even through a tool's own directory. */
  const privatePaths = [
    ...(mergeTick && settings.merge
      ? [
          ...privateFiles(settings.merge),
          ...(settings.merge.send
            ? Object.values(settings.merge.tokenFiles)
            : []),
        ]
      : []),
    ...Object.values(settings.linear ?? {}).map(({ tokenFile }) => tokenFile),
    ...Object.values(settings.jira ?? {}).map(({ tokenFile }) => tokenFile),
  ];
  const resume: ResumePublication = (held) => {
    const { grant } = held;
    const claim = claimOf(held);
    if (!claim) return undefined;
    const { workId, attempt, leaseId } = claim;
    const history = () => ledger.history(workId, attempt);
    if (!publisher.canResume({ claim }, history())) return undefined;
    return async (lease) => {
      if (!(await agentEnded(claim, lease.signal))) {
        log("unpublished", { workId, attempt, reason: "agent-may-run" });
        return "host-shutdown";
      }
      moveLeftOutput(config, leaseId);
      const ended = await publisher
        .resume(
          {
            claim,
            ...lease,
            // The process that ran the agent left it in the attempt's directory.
            measured: measuredIn(join(config.attempts, leaseId), grant),
            lease: () => ({ ...grant, grantRevision: hub.grantRevision() }),
          },
          history,
          recover,
        )
        .catch((error: unknown) => {
          // Thrown on, it would end every process that finds the slot.
          if (
            !(error instanceof HubRefusal) ||
            isDisowned(error) ||
            mayAnswerLater(error)
          )
            throw error;
          log("unpublished", { workId, attempt, reason: error.code });
          return "refused" as const;
        });
      if (ended === "refused") return "host-shutdown";
      if (ended?.state === "published")
        rmSync(unpublishedFiles(config, leaseId), {
          recursive: true,
          force: true,
        });
      if (ended?.state === "asked")
        log("finished", { workId, attempt, state: ended.state });
      else if (ended) log("finished", { workId, attempt, ...ended });
      return undefined;
    };
  };

  return {
    async ownIssues(repo, nodeIds, { signal, timeoutMs }) {
      const token = tokenUse.for(settings, repo);
      const ending = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
      try {
        return await issueAuthors(settings.forge.api, token)(nodeIds, ending);
      } catch (error) {
        if (error instanceof SettingsProblem)
          throw new ProgramFailed(error.message);
        if (!(error instanceof Unanswered)) throw error;
        const failed = new ToolFailed(error.message);
        throw error instanceof GitHubRateLimited
          ? new GitHubLimited(failed, error.retryAfterMs)
          : new GitHubUnanswered(failed);
      }
    },
    ...(linearPort ? { linear: linearPort } : {}),
    ...(jira ? { jira } : {}),
    ...(mergeTick ? { mergeTick } : {}),
    ...(privatePaths.length ? { mergePrivatePaths: privatePaths } : {}),
    resume,
    outlives: (held) => !!resume(held),
    ledger: { ...ledger, recover },
    async conflictRefusal(offer, grant, signal, afterAdmission) {
      const claim = claimOf({ offer, grant });
      if (!claim?.round?.merges) return undefined;
      const record = await publisher
        .conflictRefusal({ claim, signal }, afterAdmission)
        .catch((error: unknown) => {
          // Another owner's work goes on when this one's token cannot be used.
          if (error instanceof Unanswered || error instanceof SettingsProblem)
            throw new ProgramFailed(error.message);
          throw error;
        });
      if (!record) return undefined;
      return async () => {
        const ended = await record();
        if (ended)
          log("finished", {
            workId: claim.workId,
            attempt: claim.attempt,
            ...ended,
          });
      };
    },
    refuses(offer) {
      if (!settings.repositories.includes(offer.repo))
        return "The publisher's settings do not name the repository";
      if (
        offer.target.targetKind === "pickup" &&
        issueSourceKind(offer.workId) === "jira"
      )
        return jiraRefusal(settings, offer.workId, offer.repo);
      const linearWork =
        offer.target.targetKind === "pickup" && parseLinearWorkId(offer.workId)
          ? offer.workId
          : offer.target.targetKind === "followup" &&
              offer.target.issueWorkId &&
              parseLinearWorkId(offer.target.issueWorkId)
            ? offer.target.issueWorkId
            : undefined;
      if (!linearWork) return undefined;
      const checked = linearRoute(settings.linear, linearWork, offer.repo);
      return "refusal" in checked ? checked.refusal : undefined;
    },
    publicationApproved: (event) => {
      const key = keyOf(event.payload);
      decisions.set(key, event);
      approvalWaiters.get(key)?.(event);
    },
    discardUnfinishedAnswer,
    over(grant) {
      const { workId, attempt } = grant;
      const key = keyOf({ workId, attempt });
      decisions.delete(key);
      approvalWaiters.delete(key);
      publisher.over({ workId, attempt });
      publicationOf({ workId, attempt }).forget();
      jira?.over?.(grant);
    },
    async measure(grant, measured) {
      try {
        await report(measuredResult(grant, measured, publisher.written(grant)));
      } catch (error) {
        // The attempt had closed with a report of its own.
        if (!(error instanceof HubRefusal) || error.code !== "key-reused")
          throw error;
      }
    },
    asked(held, { question }) {
      const claim = claimOf(held);
      if (claim) publisher.questions.keep(claim, question);
    },
    expects(held) {
      const claim = claimOf(held);
      if (claim) reserveAnswerRoom(publicationOf(claim), claim, log);
    },
    proposed(held, { proposal }, { executionMeta, description } = {}) {
      const claim = claimOf(held);
      if (!claim) return;
      const result = {
        proposal,
        files: unpublishedFiles(config, claim.leaseId),
        ...(executionMeta ? { executionMeta } : {}),
        ...(description === undefined ? {} : { description }),
      };
      keepResult(claim, publicationOf(claim), result, !!executionMeta);
    },
    // Its caller looks itself whether the signal was first.
    refused: async (...refusal) =>
      (await tellRefusal(...refusal)) !== "untaken",
    async finish(finished) {
      const claim = claimOf(finished);
      if (!claim) return;
      const {
        answer,
        grant,
        executionMeta,
        measured,
        description,
        files,
        signal,
        obstacle,
        recheck,
        leaseWake,
        noted,
        proposed,
      } = finished;
      const { workId, attempt } = claim;
      const told = {
        claim,
        signal,
        ...(executionMeta ? { executionMeta } : {}),
        measured,
        noted,
      };
      if (answer.kind === "asked") {
        const ended = await publisher.questions.tell(told, answer.question);
        if (ended) log("finished", { workId, attempt, state: ended.state });
        return;
      }
      const ended =
        answer.kind === "proposed"
          ? await publisher.publish({
              claim,
              proposal: answer.proposal,
              ...(executionMeta ? { executionMeta } : {}),
              measured,
              ...(description === undefined ? {} : { description }),
              files,
              lease: () => grant,
              obstacle,
              recheck,
              ...(leaseWake ? { leaseWake } : {}),
              proposed,
              signal,
              noted,
            })
          : await publisher.fail(told, endOf(claim, answer));
      if (ended?.state === "published")
        rmSync(files, { recursive: true, force: true });
      else if (answer.kind === "proposed")
        log("unpublished", { workId, attempt, files });
      if (ended) log("finished", { workId, attempt, ...ended });
    },
  };
}

type Published = Parameters<ReturnType<typeof createPublisher>["observe"]>[0];
type ClaimRequest = Parameters<typeof observeLinearClaim>[1];
