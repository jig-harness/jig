// Scope: the host's publisher. It takes the patch and the text an attempt
// proposed and makes them one new branch and one draft pull request in the
// claimed repository, for a repair round one commit more on its branch and the
// replies to its review, or for the follow-up of a merge what it writes to the
// tracker. The agent has none of this: not the token, not the repository copy
// and no say in where the work goes.
import { sentTextIn } from "./sent-text.ts";
import type {
  WorkPublicationApprovedEvent,
  WorkResultRequest,
} from "@jig/protocol/contract";
import { DECIDED, type EffectTry } from "../effects/journal.ts";
import { appliedProofs } from "./effects.ts";
import type {
  AppliedProof,
  AttemptLease,
  PublishEffect,
  PublisherEffects,
  ThreadTarget,
} from "./effects.ts";
import { attemptBranch } from "@jig/protocol/attempt-branch";
import { prepareGuarded } from "./dashboard-preview.ts";
import { guardPickupBody } from "./pickup-close.ts";
import { prepareFollowup, shownWrite, writeOf } from "./followup.ts";
import {
  type AskOpsCheck,
  followupPlaces,
  carryPreparedFollowup,
  carryFollowupOnBranch,
} from "./followup-places.ts";
import { githubForge } from "./forge.ts";
import { gitRepository, MOVED as BRANCH_MOVED } from "./git.ts";
import { pullMark } from "./marks.ts";
import {
  checkConflictOffer,
  prepareRound,
  reprepareRound,
  requireRoundComparison,
  RoundProtectionChanged,
} from "./prepare-round.ts";
import { PublicationProblem } from "./problem.ts";
import {
  digestOf,
  patchDigestOf,
  type Proposal,
  type PublicationClaim,
  readProposal,
} from "./proposal.ts";
import {
  type Ended,
  type EndedAt,
  openPublications,
  type Prepared,
  type PreparedReply,
  type PreparedRound,
  type Publication,
  repositoryDirectory,
  type TrackerWrite,
  type Waiting,
} from "./publications.ts";
import { proposalResult, type Reported, terminalResult } from "./results.ts";
import { type PublisherSettings, tokenUse } from "./settings.ts";
import { githubThreads, type ThreadPlace, type Written } from "./threads.ts";
import { goesOn, keptResult, neverPushed, savedApproval } from "./recovery.ts";
import { askedQuestions, type CloseRequest } from "./questions.ts";
import {
  checkRoundBase,
  observePush,
  openPreparedPull,
  pushPrepared,
  pushWithRecheck,
  reprepareProtected,
  requireApprovedHead,
  requireRoundHead,
  unaskedRecheck,
  workflowPushProblem,
} from "./push.ts";
import {
  ApprovalEnded,
  carryOut,
  codeOf,
  copyRepairs,
  createPauses,
  Interrupted,
  look,
  OVER,
  outcome,
  person,
  unobstructed,
  type Work,
} from "./work.ts";
import { followupTrackerFor, linearAllowed } from "./linear-tracker.ts";
import { pickupText } from "./description-notice.ts";
import { takeTurns } from "../turns.ts";

export type WorkResult = WorkResultRequest["payload"];

export interface PublisherOptions {
  readonly instanceId: string;
  /** The private directory of the publisher, apart from every attempt's. */
  readonly directory: string;
  readonly settings: PublisherSettings;
  readonly effects: PublisherEffects;
  /** Give the hub a result. It answers a repeated one as it did the first. */
  readonly report: (result: WorkResult) => Promise<void>;
  readonly dashboardDecision?: (
    prepared: Prepared,
  ) => WorkPublicationApprovedEvent | undefined;
  /** Listen for an approval of this prepared change during one pause. */
  readonly watchApproval?: (
    prepared: Prepared,
    previousDecision: string | undefined,
  ) => (Disposable & { readonly signal: AbortSignal }) | undefined;
  /** Runs a repository's ops check. Without it no such check is complete. */
  readonly askOpsCheck?: AskOpsCheck;
  readonly now: () => number;
  /** Returns at once when `signal` ends. */
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<unknown>;
  /** Told whenever a publication starts to wait for something else. */
  readonly waits?: (
    attempt: AttemptRef,
    waiting: Omit<Waiting, "sinceMs">,
  ) => void;
  /** Told before this host repairs its copy of the attempt's repository. */
  readonly repairs?: (attempt: AttemptRef, reason: string) => void;
}

export interface ResumeRequest extends Reported {
  readonly claim: PublicationClaim;
  readonly lease: () => AttemptLease;
  readonly obstacle: () => "hold" | "hub" | undefined;
  readonly recheck: () => void;
  readonly signal: AbortSignal;
  /** Aborts when a renewal clears a local obstacle. */
  readonly leaseWake?: () => AbortSignal;
  /** Told once the Hub holds the proposal. It renews no lease of an earlier
   * process before that. */
  readonly proposed?: (() => void) | undefined;
}

export interface PublishRequest extends ResumeRequest {
  readonly executionMeta?: NonNullable<WorkResult["executionMeta"]>;
  readonly proposal: Proposal;
  /** What the issue of a pickup said at the claim. */
  readonly description?: string;
  /** Where the harness left the files the proposal names. */
  readonly files: string;
}

export function createPublisher(options: PublisherOptions) {
  const { instanceId, directory, settings, effects, now, sleep } = options;
  const publications = openPublications(directory);
  const { openedAs, wroteAs, wroteAt } = appliedProofs(now);
  /** Attempts that end at once share their repository's copy. */
  const inTurn = takeTurns();
  /** The token of the repository's owner, and no other owner's. */
  const tokenOf = (repo: string) => tokenUse.for(settings, repo);
  const places = (repo: string, token = tokenOf(repo)) => ({
    git: gitRepository(
      repositoryDirectory(directory, repo),
      repo,
      settings,
      token,
    ),
    forge: githubForge(settings.forge.api, repo, token),
    threads: githubThreads(settings.forge.api, repo, token),
  });
  const allowed = (prepared: Prepared) =>
    settings.repositories.includes(prepared.repo) &&
    prepared.forge.api === settings.forge.api &&
    prepared.forge.git === settings.forge.git &&
    linearAllowed(settings, prepared);

  /** Fetch a base branch and read from it, before another attempt fetches its
   * own branch into the same copy. */
  const onBase = <T>(
    repo: string,
    baseBranch: string,
    sha: string,
    read: (git: ReturnType<typeof gitRepository>) => Promise<T>,
  ): Promise<T> =>
    inTurn(repo, async () => {
      const { git } = places(repo);
      await git.prepare(baseBranch, sha);
      return await read(git);
    });

  const pauses = (
    request: Pick<ResumeRequest, "claim" | "signal">,
    publication: Publication,
  ) => createPauses(request, publication, options);

  const onCopy = copyRepairs(options, (repo, repair) =>
    inTurn(repo, () => repair(places(repo).git)),
  );

  const guardedBody = guardPickupBody(settings, onBase);

  async function prepare(
    request: PublishRequest,
    publication: Publication,
  ): Promise<Prepared> {
    const { claim, proposal, files } = request;
    const { repo, baseSha, round } = claim;
    if (!settings.repositories.includes(repo))
      throw person(
        "repo-unconfigured",
        `This host's publisher settings do not name ${repo}`,
      );
    const placesInRepo = places(repo);
    if (round)
      return await prepareRound(request, round, publication, {
        ...placesInRepo,
        alone: (run) => inTurn(repo, run),
        settings,
        now,
      });
    const { git, forge } = placesInRepo;
    const defaultBranch = await forge.defaultBranch();
    const baseBranch = claim.baseBranch ?? defaultBranch;
    const { workId, attempt, followup } = claim;
    const common = { workId, attempt, repo, forge: settings.forge, baseBranch };
    if (followup) {
      const place = followupPlaces(request, followup, baseBranch, options, {
        forge,
        token: tokenOf(repo),
        onBranch: (branch, read) => onBase(repo, branch, baseSha, read),
      });
      const prepared = await prepareFollowup(
        claim,
        followup.prNumber,
        proposal,
        files,
        place,
      );
      return publication.prepare({
        ...common,
        baseSha,
        commit: baseSha,
        ...prepared,
        files: [],
        preparedAtMs: now(),
      });
    }
    const draft = readProposal(claim, proposal, files);
    const { patch, patchDigest } = draft;
    const { title, body: text } = await pickupText(settings, request, draft);
    const branch = attemptBranch(workId, attempt);
    if (branch === baseBranch || branch === defaultBranch)
      throw person("branch-is-base");
    const policy = await onBase(repo, baseBranch, baseSha, (copy) =>
      copy.publicationPolicy(),
    );
    const body = await guardedBody(request, {
      body: text,
      branch,
      baseBranch,
      baseSha,
    });
    const preparedAtMs = now();
    const made = await git.commit({
      baseSha,
      patch,
      title,
      seconds: Math.floor(preparedAtMs / 1_000),
    });
    const content = {
      ...common,
      baseSha,
      branch,
      commit: made.sha,
      ...(patchDigest ? { patchDigest } : {}),
      title,
      body,
      files: made.files,
      preparedAtMs,
    };
    return prepareGuarded(publication, settings, content, policy);
  }

  /** Tracker settlement has its own approval setting. */
  const asks = ({ followup, protectedFiles: some, round }: Prepared) =>
    followup
      ? settings.followupApproval === true
      : round?.protectionChanged === true ||
        (settings.approval && (some === undefined || some.length > 0));

  const pushed = (prepared: Prepared) =>
    observePush(places(prepared.repo).git, prepared, now);

  /** What GitHub shows of the pull request, if it shows one. */
  async function opened(prepared: Prepared): Promise<AppliedProof | undefined> {
    const mark = pullMark(directory, prepared.id);
    const shown = await places(prepared.repo).forge.find(prepared, mark);
    return shown?.pullRequest.headCommitSha === prepared.commit
      ? openedAs(shown)
      : undefined;
  }

  /** What GitHub shows of one answer to a thread, if it shows it. */
  async function answered(
    { repo, round }: Prepared,
    { action, threadId }: Pick<ThreadTarget, "action" | "threadId">,
  ): Promise<AppliedProof | undefined> {
    const reply = round?.replies.find((one) => one.threadId === threadId);
    if (!round || !reply) return undefined;
    const place = { prNumber: round.prNumber, threadId };
    const { threads } = places(repo);
    const id =
      action === "reply-thread"
        ? await threads.replied(place, reply.mark)
        : await threads.resolved(place);
    return id === undefined ? undefined : wroteAs(id);
  }

  /** What the tracker shows of one write of a follow-up, if it shows it. */
  async function written(
    { repo, followup }: Prepared,
    write: TrackerWrite | undefined,
  ): Promise<AppliedProof | undefined> {
    if (!followup || !write) return undefined;
    const { tracker } = followupTrackerFor(
      settings,
      repo,
      followup,
      tokenOf(repo),
    );
    const observed = await shownWrite(tracker, followup, write);
    return observed ? wroteAt(observed.revision) : undefined;
  }

  /** Unasked replies also check policy at handover. */
  const recheckOf = (prepared: Prepared, headSha: string) =>
    prepared.followup || !settings.approval || asks(prepared)
      ? undefined
      : unaskedRecheck(prepared, headSha, places(prepared.repo), (run) =>
          inTurn(prepared.repo, run),
        );

  const push = (
    work: Work,
    prepared: Prepared,
    patchDigest: string,
    decision?: string,
  ) =>
    pushPrepared(work, prepared, patchDigest, {
      ...places(prepared.repo),
      alone: (run) => inTurn(prepared.repo, run),
      now,
      checkUnguarded: settings.approval && !asks(prepared),
      decision,
      settings,
    });

  const openPull = (work: Work, prepared: Prepared, recovering = false) =>
    openPreparedPull(work, prepared, {
      ...places(prepared.repo),
      directory,
      instanceId,
      now,
      opened,
      openedAs,
      recovering,
      guardedBody,
    });

  /** One answer to a thread, or false when GitHub or the hub refuses it. The
   * thread stays as it is then, and the next round finds it again. */
  async function answer(
    work: Work,
    prepared: Prepared,
    place: ThreadPlace,
    { threadRevision, body }: PreparedReply,
    action: ThreadTarget["action"],
    write: () => Promise<Written>,
    publicationDecisionId?: string,
  ): Promise<boolean> {
    const { repo } = prepared;
    const target: ThreadTarget = {
      action,
      repo,
      ...place,
      threadRevision,
      bodyDigest: digestOf(body),
      ...(publicationDecisionId ? { publicationDecisionId } : {}),
      bindingAuthorityGeneration: work.request.claim.authorityGeneration,
    };
    const seen = () => answered(prepared, target);
    const compare =
      prepared.round?.comparisonBaseSha || publicationDecisionId
        ? async () => {
            await requireRoundComparison(
              prepared,
              prepared.commit,
              places(repo),
            );
          }
        : undefined;
    try {
      await carryOut(
        work,
        { effectKind: "forge.write", target },
        action === "reply-thread" ? "Replying to a thread" : "Resolving it",
        async () => {
          const applied = await seen();
          if (applied) return;
          if (compare) await compare();
          else
            await checkRoundBase(
              work.request.claim,
              prepared,
              places(repo).forge,
            );
        },
        async () => {
          const before = await seen();
          if (before) return { applied: before };
          const written = await write();
          return "id" in written
            ? { applied: wroteAs(written.id) }
            : {
                refused: {
                  kind: "forge-http-rejected",
                  refusedAtMs: now(),
                  reason: written.refused,
                },
              };
        },
        recheckOf(prepared, prepared.commit) ?? compare,
      );
      return true;
    } catch (error) {
      if (error instanceof PublicationProblem && error.ends === "person")
        return false;
      throw error;
    }
  }

  /** Give every answer that can be given, whatever happens to another one. */
  async function answerThreads(
    work: Work,
    prepared: Prepared,
    { prNumber, replies }: PreparedRound,
    decision?: string,
  ) {
    const { threads } = places(prepared.repo);
    let refused = 0;
    let started = !!prepared.patchDigest;
    function stillApproved(error: unknown): never {
      if (started && error instanceof ApprovalEnded)
        throw person("approval-unavailable");
      throw error;
    }
    for (const reply of replies) {
      const place = { prNumber, threadId: reply.threadId };
      const told = await answer(
        work,
        prepared,
        place,
        reply,
        "reply-thread",
        () => threads.reply(place, reply.body),
        decision,
      ).catch(stillApproved);
      started = true;
      if (!told) refused += 1;
      else if (reply.resolve)
        await answer(
          work,
          prepared,
          place,
          reply,
          "resolve-thread",
          () => threads.resolve(place, reply),
          decision,
        ).catch(stillApproved);
    }
    if (refused)
      throw new PublicationProblem(
        "failed",
        `${refused} of ${replies.length} replies were refused`,
      );
  }

  /** A round never opens a pull request. When its push is refused, somebody
   * else's commit is there, and the next round starts from that one. */
  async function publishRound(
    work: Work,
    prepared: Prepared,
    round: PreparedRound,
    decision?: string,
  ): Promise<Ended> {
    if (prepared.patchDigest)
      try {
        await push(work, prepared, prepared.patchDigest, decision);
      } catch (error) {
        if (!(error instanceof PublicationProblem)) throw error;
        const { git } = places(prepared.repo);
        const head = await work.pause.answered(() => git.head(prepared.branch));
        throw head === prepared.baseSha
          ? error
          : new PublicationProblem("failed", BRANCH_MOVED);
      }
    await answerThreads(work, prepared, round, decision);
    return { state: "published", pullRequest: round.prNumber };
  }

  async function propose(
    request: PublishRequest,
    pause: Work["pause"],
    prepared: Prepared,
  ) {
    const blocked = await workflowPushProblem(
      request.claim,
      prepared,
      settings,
      places(prepared.repo).git,
    );
    const result = proposalResult(
      request,
      prepared,
      !blocked && asks(prepared),
      settings.dashboardApproval,
    );
    await pause.answered(() => options.report(result));
    request.proposed?.();
    if (blocked) throw person("workflow-push-right", blocked);
  }

  async function approved(
    { publication, pause }: Work,
    prepared: Prepared,
    previousDecision?: string,
  ) {
    const { id, preview } = prepared;
    const cause = {
      for: "approval",
      reason: prepared.round?.protectionChanged
        ? `The base branch now protects a changed file. Approve ${id}`
        : `approve ${id}`,
    } as const;
    while (asks(prepared) && !publication.approved(id)) {
      // An earlier process may have begun to write under it. The Hub checks it
      // again before each write.
      const saved = publication.dashboardApproval(id);
      if (saved && saved !== previousDecision) {
        pause.goOn();
        return saved;
      }
      const decision =
        settings.dashboardApproval &&
        preview &&
        options.dashboardDecision?.(prepared);
      if (
        decision &&
        decision.id !== previousDecision &&
        decision.payload.approvalId === id &&
        decision.payload.digest === preview.digest
      ) {
        publication.approve(id, now(), decision.id);
        pause.goOn();
        return decision.id;
      }
      using approval = settings.dashboardApproval
        ? options.watchApproval?.(prepared, previousDecision)
        : undefined;
      await pause.wait(cause, "steady", approval?.signal);
    }
    pause.goOn();
    return undefined;
  }

  async function afterApproval<T>(
    work: Work,
    prepared: Prepared,
    publish: (decision: string | undefined) => Promise<T>,
  ) {
    let endedDecision: string | undefined;
    for (;;) {
      const decision = await approved(work, prepared, endedDecision);
      try {
        return await publish(decision);
      } catch (error) {
        if (!(error instanceof ApprovalEnded)) throw error;
        endedDecision = decision;
      }
    }
  }

  async function carryRound(
    work: Work,
    request: PublishRequest,
    prepared: Prepared,
    round: PreparedRound,
  ) {
    for (;;) {
      await propose(request, work.pause, prepared);
      try {
        return await afterApproval(work, prepared, (decision) =>
          publishRound(work, prepared, round, decision),
        );
      } catch (error) {
        if (!(error instanceof RoundProtectionChanged)) throw error;
        prepared = await work.pause.answered(() =>
          reprepareRound(
            work.publication,
            prepared,
            round,
            error.paths,
            places(prepared.repo).git,
            settings.dashboardApproval,
          ),
        );
      }
    }
  }

  async function carry(
    work: Work,
    request: PublishRequest,
    resumed: boolean,
  ): Promise<Ended> {
    const { publication, pause } = work;
    const { claim } = request;
    return outcome(async () => {
      if (!resumed && (claim.round || claim.followup))
        publication.keep(request);
      const prepared =
        publication.prepared() ??
        (await pause.answered(() => prepare(request, publication)));
      if (!allowed(prepared)) throw person("destination-unconfigured");
      if (prepared.patchDigest !== patchDigestOf(request.proposal))
        throw person("patch-changed");
      const { round, followup, patchDigest } = prepared;
      if (round && resumed)
        await pause.answered(() =>
          requireRoundHead(places(prepared.repo).git, prepared, now),
        );
      if (round) return await carryRound(work, request, prepared, round);
      if (!followup && asks(prepared) && settings.dashboardApproval)
        publication.keep(request);
      await ask(request, work, prepared);
      if (followup)
        return await carryPreparedFollowup(prepared, {
          approve: (current) => approved(work, current),
          carry: (current, settlement) =>
            carryFollowupOnBranch(work, current, settlement, options, {
              ...places(current.repo),
              token: tokenOf(current.repo),
              onBranch: (branch, read) =>
                onBase(current.repo, branch, current.baseSha, read),
            }),
          reprepare: async () => {
            const next = await pause.answered(() =>
              prepare(request, publication),
            );
            return await ask(request, work, next);
          },
        });
      if (!patchDigest) throw person("missing-patch");
      const pushed = await pushWithRecheck(
        prepared,
        (current) =>
          afterApproval(work, current, (decision) =>
            push(work, current, patchDigest, decision),
          ),
        async (current, preview) => {
          const next = reprepareProtected(publication, current, preview);
          if (asks(next) && settings.dashboardApproval)
            publication.keep(request);
          await propose(request, pause, next);
          publication.propose(next.id);
          return next;
        },
      );
      return { state: "published", pullRequest: await openPull(work, pushed) };
    });
  }

  /** Close the attempt at the hub. An attempt that is over stays as it is. */
  async function close(
    request: Pick<PublishRequest, "claim" | "executionMeta" | "measured">,
    pause: Work["pause"],
    ended: EndedAt,
  ) {
    try {
      await pause.answered(() =>
        options.report(terminalResult(request, ended)),
      );
    } catch (error) {
      if (!OVER.has(codeOf(error))) throw error;
    }
  }

  /** Bring an attempt to its end and tell the hub, unless its signal is first. */
  async function finish(
    request: CloseRequest,
    end: (
      publication: Publication,
      pause: Work["pause"],
    ) => Promise<Ended> | Ended,
    before?: (pause: Work["pause"]) => Promise<void>,
  ): Promise<Ended | undefined> {
    const publication = publications.of(instanceId, request.claim);
    const pause = pauses(request, publication);
    try {
      await before?.(pause);
      let ended = publication.ended();
      if (!ended) {
        const result = await outcome(() =>
          onCopy(request, async () => end(publication, pause)),
        );
        const written = request.claim.followup
          ? publication.followupReceipts()
          : [];
        ended = publication.end(
          { ...result, ...(written.length ? { written } : {}) },
          now(),
        );
      }
      await close(request, pause, ended);
      return ended.end;
    } catch (error) {
      if (error instanceof Interrupted) return undefined;
      throw error;
    }
  }

  const publish = (request: PublishRequest, resumed = false) =>
    finish(request, (publication, pause) =>
      carry(
        {
          request,
          publication,
          pause,
          effects,
          token: tokenOf(request.claim.repo),
        },
        request,
        resumed,
      ),
    );

  const questions = askedQuestions(
    (claim) => publications.of(instanceId, claim),
    now,
    finish,
  );

  /** Tell the Hub what the person is asked now. */
  async function ask(
    request: PublishRequest,
    { publication, pause }: Work,
    prepared: Prepared,
  ): Promise<Prepared> {
    await propose(request, pause, prepared);
    publication.propose(prepared.id);
    return prepared;
  }

  /** Go on with a pickup that an earlier process never pushed. */
  async function publishUnsent(
    work: Work,
    {
      prepared,
      patchDigest,
      untold,
    }: NonNullable<ReturnType<typeof neverPushed>>,
  ): Promise<Ended> {
    const { request, publication } = work;
    if (untold) await ask({ ...request, ...untold }, work, prepared);
    const pushed = await pushWithRecheck(
      prepared,
      (current) =>
        afterApproval(work, current, (decision) =>
          push(work, current, patchDigest, decision),
        ),
      async (current, preview) => {
        const saved = publication.kept();
        if (!saved) throw person("protected-files-changed");
        const next = reprepareProtected(publication, current, preview);
        return await ask({ ...request, ...saved }, work, next);
      },
    );
    return { state: "published", pullRequest: await openPull(work, pushed) };
  }

  async function resume(
    request: ResumeRequest,
    history: () => readonly EffectTry[],
    recover: () => Promise<void>,
  ) {
    const { claim } = request;
    const asked = questions.of(claim);
    if (asked) return questions.tell(request, asked.question);
    const publication = publications.of(instanceId, claim);
    const kept = keptResult(claim, publication, history());
    if (kept) return publish({ ...request, ...kept }, true);
    request.proposed?.();
    return finish(
      request,
      (publication, pause) =>
        outcome(async () => {
          const unsent = neverPushed(claim, publication, history());
          const prepared =
            unsent?.prepared ??
            savedApproval(claim, publication, history())?.prepared;
          if (
            !prepared ||
            !allowed(prepared) ||
            prepared.repo !== claim.repo ||
            prepared.baseSha !== claim.baseSha ||
            prepared.workId !== claim.workId ||
            prepared.attempt !== claim.attempt ||
            prepared.branch !== attemptBranch(claim.workId, claim.attempt)
          )
            throw person("destination-changed");
          const token = tokenOf(claim.repo);
          const work = { request, publication, pause, effects, token };
          if (unsent) return await publishUnsent(work, unsent);
          await pause.answered(() =>
            requireApprovedHead(claim, prepared, places(prepared.repo)),
          );
          for (;;) {
            const push = savedApproval(claim, publication, history())?.push;
            if (push?.step === "applied" && push.reported) break;
            if (
              !push ||
              push.code === DECIDED ||
              !["handed-over", "uncertain", "applied"].includes(push.step)
            )
              throw person("push-unproven");
            await pause.wait(
              {
                for: "hub",
                reason: "The Hub has yet to record the approved push",
              },
              "steady",
            );
            await recover();
            await unobstructed(work);
            await pause.answered(() =>
              requireApprovedHead(claim, prepared, places(prepared.repo)),
            );
          }
          return {
            state: "published",
            pullRequest: await openPull(work, prepared, true),
          };
        }),
      async (pause) => {
        await unobstructed({ request, pause });
      },
    );
  }

  return {
    /**
     * Publish one attempt and close it at the hub. Call it again with the same
     * request after a crash: it goes on where it was and publishes nothing
     * twice. `undefined` means the signal ended it before the attempt did.
     */
    publish: (request: PublishRequest) => publish(request),

    canResume: (
      { claim }: Pick<ResumeRequest, "claim">,
      history: readonly EffectTry[],
    ) => goesOn(claim, publications.of(instanceId, claim), history),
    resume,

    /** A conflict worker may only start from the exact tip it will merge. */
    async conflictRefusal(
      request: Pick<PublishRequest, "claim" | "signal">,
      afterAdmission: boolean,
    ) {
      const { claim, signal } = request;
      const check = () =>
        onCopy(
          request,
          () =>
            inTurn(claim.repo, () =>
              checkConflictOffer(
                claim,
                places(claim.repo),
                AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
              ),
            ),
          // An admission does not last, and no finished work is at stake.
          afterAdmission ? [0, 0] : undefined,
        );
      try {
        if (afterAdmission) await check();
        else
          await pauses(request, publications.of(instanceId, claim)).answered(
            check,
          );
      } catch (error) {
        if (signal.aborted || error instanceof Interrupted) return undefined;
        if (!(error instanceof PublicationProblem)) throw error;
        return () =>
          finish(request, () => ({
            state: error.ends,
            reason: error.message,
          }));
      }
      return undefined;
    },

    /** Close an attempt at the hub that has nothing to publish. */
    fail: (request: CloseRequest, end: Ended) => finish(request, () => end),

    questions,

    /** What the attempt has written to the tracker so far. */
    written(attempt: AttemptRef) {
      try {
        return publications.of(instanceId, attempt).followupReceipts();
      } catch (error) {
        // What the attempt used counts without a damaged record.
        if (error instanceof PublicationProblem) return [];
        throw error;
      }
    },

    /** The attempt is over for this host. What it still proposed waits for
     * nobody any more, because an approval could not publish it. */
    over(attempt: AttemptRef) {
      const publication = publications.of(instanceId, attempt);
      try {
        if (!publication.prepared() || publication.ended()) return;
      } catch (error) {
        // A damaged record approves nothing either.
        if (error instanceof PublicationProblem) return;
        throw error;
      }
      publication.end(
        { state: "stopped", reason: "The attempt ended before it published" },
        now(),
      );
    },

    sentText: sentTextIn(publications, instanceId, allowed),

    /** What the destination shows of an effect the ledger handed over before
     * this program last ended. Nothing, when it proves nothing. */
    async observe(effect: {
      readonly request: AttemptRef & PublishEffect;
    }): Promise<{ readonly applied: AppliedProof } | undefined> {
      const { request } = effect;
      const prepared = publications.of(instanceId, request).prepared();
      if (!prepared || !allowed(prepared)) return undefined;
      if (request.effectKind === "git.push") {
        const { target } = request;
        if (
          target.repo !== prepared.repo ||
          target.branch !== prepared.branch ||
          target.expectedNewHeadSha !== prepared.commit
        )
          return undefined;
        const proof = await pushed(prepared);
        return proof && { applied: proof };
      }
      if (
        request.effectKind === "forge.write" &&
        request.target.action === "pr-open"
      ) {
        const { target } = request;
        if (
          target.repo !== prepared.repo ||
          target.headBranch !== prepared.branch ||
          target.baseBranch !== prepared.baseBranch ||
          target.titleDigest !== digestOf(prepared.title) ||
          target.bodyDigest !== digestOf(prepared.body)
        )
          return undefined;
        const proof = await opened(prepared);
        return proof && { applied: proof };
      }
      const { followup } = prepared;
      const proof = await look(sleep, async () => {
        if (request.effectKind === "tracker.write")
          return written(
            prepared,
            followup && writeOf(followup, request.target),
          );
        const { target } = request;
        return target.action === "pr-open"
          ? undefined
          : answered(prepared, target);
      });
      return proof && { applied: proof };
    },
  };
}

type AttemptRef = Pick<PublicationClaim, "workId" | "attempt">;

export type Publisher = ReturnType<typeof createPublisher>;
