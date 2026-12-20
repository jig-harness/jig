// Scope: the host's publisher. It takes the patch and the text an attempt
// proposed and makes them one new branch and one draft pull request in the
// claimed repository, for a repair round one commit more on its branch and the
// replies to its review, or for the follow-up of a merge what it writes to the
// tracker. The agent has none of this: not the token, not the repository copy
// and no say in where the work goes.
import type {
  WorkPublicationApprovedEvent,
  WorkResultRequest,
} from "@jig/protocol/contract";
import { DECIDED, type EffectTry } from "../effects/journal.ts";
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import { publicationRefusals } from "@jig/protocol/publication-preview";
import type {
  AppliedProof,
  AttemptLease,
  EffectOutcome,
  PublishEffect,
  PublisherEffects,
  ThreadTarget,
} from "./effects.ts";
import { attemptBranch } from "@jig/protocol/attempt-branch";
import { previewOf } from "./dashboard-preview.ts";
import {
  makeWrite,
  prepareFollowup,
  shownWrite,
  trackerTarget,
  WHAT,
  writeOf,
} from "./followup.ts";
import { githubForge, type ShownPull } from "./forge.ts";
import { gitRepository, MOVED as BRANCH_MOVED } from "./git.ts";
import { pullMark } from "./marks.ts";
import { PublicationProblem, Unanswered } from "./problem.ts";
import {
  digestOf,
  patchDigestOf,
  type Proposal,
  type PublicationClaim,
  readProposal,
  readRound,
} from "./proposal.ts";
import {
  type Ended,
  type EndedAt,
  openPublications,
  type Prepared,
  type PreparedFollowup,
  type PreparedReply,
  type PreparedRound,
  type Publication,
  repositoryDirectory,
  type TrackerWrite,
  type Waiting,
} from "./publications.ts";
import {
  type PublisherSettings,
  readToken,
  SettingsProblem,
} from "./settings.ts";
import {
  githubThreads,
  requireOwnBranch,
  type ThreadPlace,
  type Written,
} from "./threads.ts";
import { pushEffect, savedApproval } from "./recovery.ts";
import { githubTracker } from "./tracker.ts";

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
  readonly now: () => number;
  /** Returns at once when `signal` ends. */
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<unknown>;
  /** Told whenever a publication starts to wait for something else. */
  readonly waits?: (
    attempt: AttemptRef,
    waiting: Omit<Waiting, "sinceMs">,
  ) => void;
}

export interface ResumeRequest {
  readonly claim: PublicationClaim;
  readonly lease: () => AttemptLease;
  readonly obstacle: () => "hold" | "hub" | undefined;
  readonly recheck: () => void;
  readonly signal: AbortSignal;
}

export interface PublishRequest extends ResumeRequest {
  readonly claim: PublicationClaim;
  readonly proposal: Proposal;
  /** Where the harness left the files the proposal names. */
  readonly files: string;
}

const RETRY_MS = 5_000;
/** The longest pause between two tries of something that does not answer. */
const LONGEST_MS = 300_000;
/** A new delivery about the issue is read within seconds. Longer than this,
 * its facts have changed, and a person decides. */
const STALE_TRIES = 24;
/** How often to look for an effect whose answer was lost. */
const LOOKS = 5;

/** The hub's answers that say only: not now. */
const PASSING = new Set([
  "hub-unreachable",
  "unverified-reply",
  "hub-busy",
  "rate-limited",
  "recovery-paused",
  "quarantine-active",
  "deadline-passed",
  // The host renews the lease of a proposal after any outage, or stops it.
  "lease-expired",
]);
/** The ledger's own words for a try that the hub never admitted. */
const UNHEARD = new Set([
  "never-reserved",
  "never-consumed",
  "never-handed-over",
]);
/** The evidence or the grant moved. It may settle as it was. */
const MOVED = new Set(["stale-revision", "stale-generation", "grant-stale"]);
/** The attempt is no longer this host's to publish. */
const OVER = new Set([
  "lease-lost",
  "attempt-closed",
  "incarnation-fenced",
  "work-stopped",
]);

class Obstructed extends Error {}

class Interrupted extends Error {
  override name = "Interrupted";
}

/** What an attempt did to the pull request that its result names. */
function didWhat({ attempt, round, followup }: PublicationClaim): string {
  if (round) return `Finished round ${attempt} of`;
  return followup
    ? "Followed up the merge of"
    : "Opened the draft pull request";
}

class Stopped extends Error {
  override name = "Stopped";
}

class Reverted extends Error {
  override name = "Reverted";
  constructor() {
    super("The merge was reverted, so the issue stays open");
  }
}

class ApprovalEnded extends Error {
  override name = "ApprovalEnded";
}

const codeOf = (error: unknown) =>
  error instanceof Error && "code" in error ? String(error.code) : "";

type Cause = Omit<Waiting, "sinceMs">;

/** What a call that failed without changing anything waits for. */
function causeOf(error: unknown): Cause | undefined {
  if (error instanceof Unanswered || error instanceof SettingsProblem)
    return { for: "forge", reason: error.message };
  const code = codeOf(error);
  return PASSING.has(code) ? { for: "hub", reason: code } : undefined;
}

const HELD: Record<"hold" | "hub", Cause> = {
  hold: { for: "release", reason: "The work is held" },
  hub: { for: "hub", reason: "The hub has not renewed the lease" },
};

const person = (reason: string) => new PublicationProblem("person", reason);

/** What an effect waits for that the hub did not admit. */
function waitsToStart(
  effect: PublishEffect,
  { code, reported }: { readonly code: string; readonly reported: boolean },
  what: string,
): Cause {
  if (
    code === "proposal-mismatch" &&
    reported &&
    effect.effectKind === "git.push" &&
    effect.target.publicationDecisionId
  )
    throw new ApprovalEnded();
  if (OVER.has(code)) throw new Stopped(code);
  if (MOVED.has(code)) return { for: "evidence", reason: code };
  if (PASSING.has(code)) return { for: "hub", reason: code };
  // The hub refused nothing. The ledger allows a new try once it has heard of
  // this one, and counts those that cost one.
  if (!reported || UNHEARD.has(code))
    return { for: "hub", reason: `${what}: the hub has not answered` };
  throw person(`The hub does not admit it: ${what} (${code})`);
}

/** What an effect that is not done waits for before it is asked for again.
 * Throws when it has ended and did not happen. */
function waitsOn(
  effect: PublishEffect,
  outcome: EffectOutcome,
  what: string,
): Cause {
  switch (outcome.state) {
    case "applied":
    case "running":
      return { for: "hub", reason: `${what}: the hub has yet to record it` };
    case "refused": {
      const { reason } = outcome.proof as { reason?: string };
      throw person(`${what} was refused: ${reason ?? "no reason given"}`);
    }
    case "uncertain":
      // Only the destination or the owner can say. After "not applied" the
      // ledger hands the same effect over once more.
      return {
        for: "decision",
        reason: `${what} may have happened, and nothing shows that it did`,
      };
    case "absent":
    case "waiting-for-person":
      throw person(`${what} did not succeed`);
    case "not-started":
      return waitsToStart(effect, outcome, what);
  }
}

const OUTCOMES = {
  published: "completed",
  failed: "failed",
  person: "refused",
  stopped: "aborted",
} as const satisfies Record<Ended["state"], WorkResult["outcome"]>;

export function createPublisher(options: PublisherOptions) {
  const { instanceId, directory, settings, effects, now, sleep } = options;
  const publications = openPublications(directory);
  const token = () => readToken(settings.tokenFile);
  const places = (repo: string) => ({
    git: gitRepository(
      repositoryDirectory(directory, repo),
      repo,
      settings,
      token,
    ),
    forge: githubForge(settings.forge.api, repo, token),
    threads: githubThreads(settings.forge.api, repo, token),
    tracker: githubTracker(settings.forge.api, repo, token),
  });
  const allowed = ({ repo, forge }: Prepared) =>
    settings.repositories.includes(repo) &&
    forge.api === settings.forge.api &&
    forge.git === settings.forge.git;

  /** The pauses of one publication: longer each time while the same thing is
   * missing, and written down for its owner. */
  function pauses(
    { claim, signal }: Pick<PublishRequest, "claim" | "signal">,
    publication: Publication,
  ) {
    let current: Cause | undefined;
    let nextMs = RETRY_MS;
    function goOn() {
      if (current) publication.goOn();
      current = undefined;
    }
    /** `steady` is for what costs nothing to look at again. */
    async function wait(cause: Cause, pace: "steady" | "growing") {
      if (signal.aborted) throw new Interrupted();
      if (current?.for !== cause.for || current.reason !== cause.reason) {
        publication.wait({ ...cause, sinceMs: now() });
        options.waits?.(claim, cause);
        current = cause;
        nextMs = RETRY_MS;
      }
      await sleep(nextMs, signal);
      if (signal.aborted) throw new Interrupted();
      if (pace === "growing") nextMs = Math.min(nextMs * 2, LONGEST_MS);
    }
    return {
      wait,
      goOn,
      /** Repeat what changes nothing until it is answered. */
      async answered<T>(ask: () => Promise<T>): Promise<T> {
        for (let hasWaited = false; ; hasWaited = true) {
          if (signal.aborted) throw new Interrupted();
          try {
            const answer = await ask();
            if (hasWaited) goOn();
            return answer;
          } catch (error) {
            const cause = causeOf(error);
            if (!cause) throw error;
            await wait(cause, "growing");
          }
        }
      },
    };
  }

  /** A fixed subject, because the agent writes none for a round. */
  const roundTitle = (
    { attempt, round }: PublicationClaim,
    isReview: boolean,
  ) =>
    `${isReview ? "Answer the review" : "Repair the failed checks"} of #${round?.prNumber} (round ${attempt})`;

  /** The replies of a round as they will be posted. */
  function repliesOf(
    { repo, workId, attempt }: PublicationClaim,
    replies: ReturnType<typeof readRound>["replies"],
  ): PreparedReply[] {
    const mayResolve = settings.resolveThreads.includes(repo);
    return replies.map(({ threadId, threadRevision, body, resolve }) => {
      const name = digestOf(JSON.stringify([workId, attempt, threadId]));
      const mark = `<!-- jig:reply ${name.slice(-32)} -->`;
      return {
        threadId,
        threadRevision,
        body: `${body}\n\n${mark}`,
        mark,
        resolve: mayResolve && resolve === true,
      };
    });
  }

  async function prepareRound(
    { claim, proposal, files }: PublishRequest,
    { prNumber, branch }: NonNullable<PublicationClaim["round"]>,
    publication: Publication,
  ): Promise<Prepared> {
    const { repo, baseSha, workId, attempt } = claim;
    const { patch, replies } = readRound(claim, proposal, files);
    const patchDigest = patchDigestOf(proposal);
    const { git, forge } = places(repo);
    requireOwnBranch(branch);
    const defaultBranch = await forge.defaultBranch();
    const baseBranch = claim.baseBranch ?? defaultBranch;
    if (branch === baseBranch || branch === defaultBranch)
      throw person("The round's branch is a base branch");
    if (claim.baseBranch !== undefined)
      await forge.requireBase(prNumber, branch, baseBranch);
    await git.prepare(branch, baseSha, true);
    const preparedAtMs = now();
    const title = roundTitle(claim, "threadOutcomes" in proposal);
    const seconds = Math.floor(preparedAtMs / 1_000);
    const made = patch
      ? await git.commit({ baseSha, patch, title, seconds })
      : { sha: baseSha, files: [] };
    return publication.prepare({
      workId,
      attempt,
      repo,
      forge: settings.forge,
      baseBranch,
      baseSha,
      branch,
      commit: made.sha,
      ...(patchDigest ? { patchDigest } : {}),
      title,
      body: "",
      files: made.files,
      round: { prNumber, replies: repliesOf(claim, replies) },
      preparedAtMs,
    });
  }

  async function prepare(
    request: PublishRequest,
    publication: Publication,
  ): Promise<Prepared> {
    const { claim, proposal, files } = request;
    const { repo, baseSha, round } = claim;
    if (!settings.repositories.includes(repo))
      throw person(`This host's publisher settings do not name ${repo}`);
    if (round) return await prepareRound(request, round, publication);
    const { git, forge, tracker } = places(repo);
    const defaultBranch = await forge.defaultBranch();
    const baseBranch = claim.baseBranch ?? defaultBranch;
    const { workId, attempt, followup } = claim;
    const common = { workId, attempt, repo, forge: settings.forge, baseBranch };
    if (followup) {
      const place = { git, tracker, directory, managedBase: baseBranch };
      const { prNumber } = followup;
      return publication.prepare({
        ...common,
        baseSha,
        commit: baseSha,
        ...(await prepareFollowup(claim, prNumber, proposal, files, place)),
        files: [],
        preparedAtMs: now(),
      });
    }
    const draft = readProposal(claim, proposal, files);
    const { patch, patchDigest, title, body } = draft;
    const branch = attemptBranch(workId, attempt);
    if (branch === baseBranch || branch === defaultBranch)
      throw person("The attempt's branch is a base branch");
    await git.prepare(baseBranch, baseSha, false);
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
    if (!settings.dashboardApproval || !settings.approval)
      return publication.prepare(content);
    const [config, diff] = await Promise.all([
      git.publicationPolicy(),
      git.publicationDiff(baseSha, made.sha),
    ]);
    const preview = previewOf(content, config, diff);
    return publication.prepare({ ...content, ...(preview ? { preview } : {}) });
  }

  /** What the remote shows of the push, if it shows that it happened. */
  async function pushed(prepared: Prepared): Promise<AppliedProof | undefined> {
    const head = await places(prepared.repo).git.head(prepared.branch);
    return head === prepared.commit
      ? {
          kind: "git-push-applied",
          observedCommitSha: prepared.commit,
          observedAtMs: now(),
        }
      : undefined;
  }

  const openedAs = ({ number, pullRequest }: ShownPull): AppliedProof => ({
    kind: "forge-write-applied",
    forgeRecordId: String(number),
    pullRequest,
    observedAtMs: now(),
  });

  /** What GitHub shows of the pull request, if it shows one. */
  async function opened(prepared: Prepared): Promise<AppliedProof | undefined> {
    const mark = pullMark(directory, prepared.id);
    const shown = await places(prepared.repo).forge.find(prepared, mark);
    return shown?.pullRequest.headCommitSha === prepared.commit
      ? openedAs(shown)
      : undefined;
  }

  const wroteAs = (id: string): AppliedProof => ({
    kind: "forge-write-applied",
    forgeRecordId: id,
    observedAtMs: now(),
  });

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

  const wroteAt = (revision: number): AppliedProof => ({
    kind: "tracker-write-applied",
    trackerRevision: revision,
    observedAtMs: now(),
  });

  /** What GitHub shows of one write of a follow-up, if it shows it. */
  async function written(
    { repo, followup }: Prepared,
    write: TrackerWrite | undefined,
  ): Promise<AppliedProof | undefined> {
    if (!followup || !write) return undefined;
    const at = await shownWrite(places(repo).tracker, followup, write);
    return at === undefined ? undefined : wroteAt(at);
  }

  /** Look for an effect whose answer was lost. It may still be on its way, so
   * finding nothing proves nothing. */
  async function look(
    seen: () => Promise<AppliedProof | undefined>,
  ): Promise<AppliedProof | undefined> {
    for (let looks = 1; ; looks += 1) {
      try {
        const proof = await seen();
        if (proof) return proof;
      } catch (error) {
        if (!causeOf(error)) throw error;
      }
      if (looks === LOOKS) return undefined;
      await sleep(RETRY_MS);
    }
  }

  /** Wait until no hold and no unrenewed lease is in the way. Says whether one
   * was. */
  async function unobstructed({
    request,
    pause,
  }: Pick<Work, "request" | "pause">): Promise<boolean> {
    let waited = false;
    for (
      let obstacle = request.obstacle();
      obstacle;
      obstacle = request.obstacle()
    ) {
      waited = true;
      await pause.wait(HELD[obstacle], "steady");
    }
    if (waited) pause.goOn();
    return waited;
  }

  async function handOff(
    { request, pause }: Work,
    effect: PublishEffect,
    write: Parameters<PublisherEffects["perform"]>[2],
    check?: () => Promise<void>,
  ) {
    const { signal } = request;
    const before = async () => {
      if (check) await check();
      if (signal.aborted) throw new Interrupted();
      if (request.obstacle()) throw new Obstructed();
    };
    return await pause
      .answered(() => effects.perform(request.lease(), effect, write, before))
      .catch((error: unknown) => {
        if (error instanceof Obstructed) return undefined;
        throw error;
      });
  }

  /** Do one effect to its recorded end, or say why it cannot be done. `look`
   * reads the destination first: a hand-over that only fails to reach it would
   * leave an outcome that nobody knows. */
  async function carryOut(
    work: Work,
    effect: PublishEffect,
    what: string,
    look: () => Promise<unknown>,
    handOver: Parameters<PublisherEffects["perform"]>[2],
    check?: () => Promise<void>,
  ): Promise<object> {
    const { request, pause } = work;
    const { signal } = request;
    for (let moved = 0; moved < STALE_TRIES; ) {
      if (await unobstructed(work)) moved = 0;
      await pause.answered(look);
      const outcome = await handOff(work, effect, handOver, check);
      if (!outcome) continue;
      if (signal.aborted) throw new Interrupted();
      if (outcome.state === "applied" && outcome.reported) {
        pause.goOn();
        return outcome.proof;
      }
      const cause = waitsOn(effect, outcome, what);
      const isMoved = cause.for === "evidence";
      if (isMoved) {
        moved += 1;
        request.recheck();
      }
      await pause.wait(cause, isMoved ? "steady" : "growing");
    }
    if (request.claim.round)
      throw new PublicationProblem("failed", "The pull request keeps changing");
    throw person("The issue changed while the attempt worked on it");
  }

  async function checkRoundBase(
    { claim }: Pick<ResumeRequest, "claim">,
    prepared: Prepared,
  ) {
    const { repo, branch, round } = prepared;
    if (round && claim.baseBranch !== undefined)
      await places(repo).forge.requireBase(
        round.prNumber,
        branch,
        claim.baseBranch,
      );
  }

  async function checkApprovedBase(
    { claim }: Pick<ResumeRequest, "claim">,
    prepared: Prepared,
  ) {
    const { git, forge } = places(prepared.repo);
    const currentDefault = await forge.defaultBranch();
    if (
      prepared.branch === currentDefault ||
      (claim.baseBranch === undefined && currentDefault !== prepared.baseBranch)
    )
      throw person(
        "The default branch changed after the proposal was prepared",
      );
    await git.prepare(prepared.baseBranch, prepared.baseSha, false);
    const config = await git.publicationPolicy();
    if (
      previewOf(prepared, config, prepared.preview?.diff)?.digest !==
      prepared.preview?.digest
    )
      throw person(
        "The protected files changed after the proposal was prepared",
      );
  }

  async function push(
    work: Work,
    prepared: Prepared,
    patchDigest: string,
    publicationDecisionId?: string,
  ) {
    const { request } = work;
    const { repo, branch, commit, baseSha, round } = prepared;
    const { git } = places(repo);
    const from = round ? baseSha : null;
    await carryOut(
      work,
      pushEffect(request.claim, prepared, patchDigest, publicationDecisionId),
      `Pushing ${branch}`,
      async () => {
        await checkRoundBase(request, prepared);
        if (publicationDecisionId) await checkApprovedBase(request, prepared);
        return pushed(prepared);
      },
      async () => {
        const result = await git.push(branch, from, commit);
        // Git sends a push again when the connection ends before the answer.
        // The second one is refused, because the first moved the branch.
        const proof = await pushed(prepared);
        if (proof) return { applied: proof };
        if (result.kind === "refused")
          return {
            refused: {
              kind: "git-lease-rejected",
              refusedAtMs: now(),
              reason: result.reason || "The remote rejected the branch",
            },
          };
        throw new Unanswered("The pushed branch is not there");
      },
    );
  }

  async function openPull(work: Work, prepared: Prepared, recovering = false) {
    const { request } = work;
    const { repo, branch, baseBranch, title, body } = prepared;
    const { forge } = places(repo);
    const mark = pullMark(directory, prepared.id);
    const draft = { ...prepared, body: `${body}\n\n${mark}` };
    let existing: ShownPull | undefined;
    const check = async () => {
      existing = await forge.find(prepared);
      if (existing) {
        const marked = await opened(prepared);
        if (
          marked?.kind !== "forge-write-applied" ||
          marked.forgeRecordId !== String(existing.number)
        )
          throw person(publicationRefusals["another-pull"]);
      }
      await approvedHead(request.claim, prepared);
    };
    const proof = await carryOut(
      work,
      {
        effectKind: "forge.write",
        target: {
          action: "pr-open",
          repo,
          baseBranch,
          headBranch: branch,
          titleDigest: digestOf(title),
          bodyDigest: digestOf(body),
          bindingAuthorityGeneration: request.claim.authorityGeneration,
        },
      },
      `Opening the pull request of ${branch}`,
      recovering ? check : () => opened(prepared),
      async () => {
        if (recovering && existing) return { applied: openedAs(existing) };
        const result = recovering
          ? await forge.create(draft)
          : await forge.open(draft);
        return result.kind === "open"
          ? { applied: openedAs(result.shown) }
          : {
              refused: {
                kind: "forge-http-rejected",
                httpStatus: result.status,
                refusedAtMs: now(),
                reason: `GitHub answered ${result.status}`,
              },
            };
      },
      recovering ? check : undefined,
    );
    return Number((proof as { forgeRecordId?: string }).forgeRecordId);
  }

  async function approvedHead(claim: PublicationClaim, prepared: Prepared) {
    const { git, forge } = places(prepared.repo);
    const defaultBranch = await forge.defaultBranch();
    if (
      prepared.branch === defaultBranch ||
      prepared.baseBranch !== (claim.baseBranch ?? defaultBranch) ||
      !(await git.head(prepared.baseBranch))
    )
      throw person(publicationRefusals["base-changed"]);
    const head = await git.head(prepared.branch);
    if (!head) throw person(publicationRefusals["branch-absent"]);
    if (head !== prepared.commit)
      throw person(publicationRefusals["branch-moved"]);
  }

  /** One answer to a thread, or false when GitHub or the hub refuses it. The
   * thread stays as it is then, and the next round finds it again. */
  async function answer(
    work: Work,
    prepared: Prepared,
    place: ThreadPlace,
    { threadRevision, body }: PreparedReply,
    action: ThreadTarget["action"],
    write: () => Promise<Written>,
  ): Promise<boolean> {
    const { repo } = prepared;
    const target: ThreadTarget = {
      action,
      repo,
      ...place,
      threadRevision,
      bodyDigest: digestOf(body),
      bindingAuthorityGeneration: work.request.claim.authorityGeneration,
    };
    const seen = () => answered(prepared, target);
    try {
      await carryOut(
        work,
        { effectKind: "forge.write", target },
        action === "reply-thread" ? "Replying to a thread" : "Resolving it",
        async () => {
          await checkRoundBase(work.request, prepared);
          return seen();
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
  ) {
    const { threads } = places(prepared.repo);
    let refused = 0;
    for (const reply of replies) {
      const place = { prNumber, threadId: reply.threadId };
      const told = await answer(
        work,
        prepared,
        place,
        reply,
        "reply-thread",
        () => threads.reply(place, reply.body),
      );
      if (!told) refused += 1;
      else if (reply.resolve)
        await answer(work, prepared, place, reply, "resolve-thread", () =>
          threads.resolve(place, reply),
        );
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
  ): Promise<Ended> {
    if (prepared.patchDigest)
      try {
        await push(work, prepared, prepared.patchDigest);
      } catch (error) {
        if (!(error instanceof PublicationProblem)) throw error;
        const { git } = places(prepared.repo);
        const head = await work.pause.answered(() => git.head(prepared.branch));
        throw new PublicationProblem(
          "failed",
          head === prepared.baseSha ? error.message : BRANCH_MOVED,
        );
      }
    await answerThreads(work, prepared, round);
    return { state: "published", pullRequest: round.prNumber };
  }

  /** Make one write of a follow-up. Whether the merge still stands is looked
   * at again before every try to close the issue. */
  async function writeTracker(
    work: Work,
    prepared: Prepared,
    followup: PreparedFollowup,
    write: TrackerWrite,
  ) {
    const { repo, baseBranch, baseSha: mergeSha } = prepared;
    const { git, tracker } = places(repo);
    const seen = () => written(prepared, write);
    const target = trackerTarget(work.request.claim, followup, write);
    await carryOut(
      work,
      { effectKind: "tracker.write", target },
      WHAT[write.action],
      async () => {
        if (write.action !== "state-transition") return await seen();
        await git.prepare(baseBranch, mergeSha, false);
        if (await git.isReverted(mergeSha, followup.prNumber))
          throw new Reverted();
        return await seen();
      },
      async () => {
        const before = await seen();
        if (before) return { applied: before };
        const result = await makeWrite(tracker, followup, write);
        return "revision" in result
          ? { applied: wroteAt(result.revision) }
          : {
              refused: {
                kind: "tracker-http-rejected",
                httpStatus: result.refused,
                refusedAtMs: now(),
                reason: `GitHub answered ${result.refused}`,
              },
            };
      },
    );
  }

  /** Make the writes of a follow-up in their order. A merge that was reverted
   * while it waited closes nothing. */
  async function publishFollowup(
    work: Work,
    prepared: Prepared,
    followup: PreparedFollowup,
  ): Promise<Ended> {
    const ended = {
      state: "published",
      pullRequest: followup.prNumber,
    } as const;
    for (const write of followup.writes)
      try {
        await writeTracker(work, prepared, followup, write);
      } catch (error) {
        if (!(error instanceof Reverted)) throw error;
        return { ...ended, undone: error.message };
      }
    return ended;
  }

  async function propose(
    request: PublishRequest,
    pause: Work["pause"],
    prepared: Prepared,
  ) {
    const { claim, proposal } = request;
    const preview =
      settings.dashboardApproval && settings.approval
        ? prepared.preview
        : undefined;
    const result: WorkResult = {
      // The owner may turn the approval off while a proposal waits for it. That
      // is another report, and a key stands for one report.
      idempotencyKey: `proposal:${prepared.id}${preview ? ":dashboard" : settings.approval ? "" : ":unasked"}`,
      workId: claim.workId,
      attempt: claim.attempt,
      leaseId: claim.leaseId,
      resultKind: "proposal",
      outcome: "proposed",
      evidenceRevision: claim.evidenceRevision,
      ...(prepared.patchDigest ? { patchDigest: prepared.patchDigest } : {}),
      ...(settings.approval ? { approvalId: prepared.id } : {}),
      ...(preview ? { publicationPreview: preview } : {}),
      artifactDigests: proposal.artifacts.map(
        ({ artifactId, kind, digest, sizeBytes }) => ({
          artifactId,
          kind,
          digest,
          sizeBytes,
        }),
      ),
      usage: proposal.usage,
      ...(proposal.learningSignals
        ? { learningSignals: proposal.learningSignals }
        : {}),
      summary: proposal.summary,
      completedAtMs: prepared.preparedAtMs,
    };
    await pause.answered(() => options.report(result));
  }

  async function approved(
    { publication, pause }: Work,
    prepared: Prepared,
    previousDecision?: string,
  ) {
    const { id, preview } = prepared;
    const cause = { for: "approval", reason: `approve ${id}` } as const;
    while (settings.approval && !publication.approved(id)) {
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
      await pause.wait(cause, "steady");
    }
    pause.goOn();
    return undefined;
  }

  async function pushApproved(
    work: Work,
    prepared: Prepared,
    patchDigest: string,
  ) {
    let endedDecision: string | undefined;
    for (;;) {
      const decision = await approved(work, prepared, endedDecision);
      try {
        await push(work, prepared, patchDigest, decision);
        return;
      } catch (error) {
        if (!(error instanceof ApprovalEnded)) throw error;
        endedDecision = decision;
      }
    }
  }

  async function outcome(run: () => Promise<Ended>): Promise<Ended> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof PublicationProblem)
        return { state: error.ends, reason: error.message };
      if (error instanceof Stopped || OVER.has(codeOf(error)))
        return {
          state: "stopped",
          reason: error instanceof HubRefusal ? error.code : String(error),
        };
      throw error;
    }
  }

  async function carry(work: Work, request: PublishRequest): Promise<Ended> {
    const { publication, pause } = work;
    return outcome(async () => {
      const prepared =
        publication.prepared() ??
        (await pause.answered(() => prepare(request, publication)));
      if (!allowed(prepared))
        throw person("The publication's destination is no longer configured");
      if (prepared.patchDigest !== patchDigestOf(request.proposal))
        throw person("The attempt already proposed another patch");
      await propose(request, pause, prepared);
      // Work shows no round and no follow-up: what they write is not in the
      // preview. So the owner approves them on their host.
      if (prepared.round) {
        await approved(work, prepared);
        return await publishRound(work, prepared, prepared.round);
      }
      if (prepared.followup) {
        await approved(work, prepared);
        return await publishFollowup(work, prepared, prepared.followup);
      }
      if (!prepared.patchDigest) throw person("The proposal has no patch");
      await pushApproved(work, prepared, prepared.patchDigest);
      const pullRequest = await openPull(work, prepared);
      return { state: "published", pullRequest };
    });
  }

  /** Close the attempt at the hub. An attempt that is over stays as it is. */
  async function close(
    { claim }: Pick<PublishRequest, "claim">,
    pause: Work["pause"],
    { end, endedAtMs }: EndedAt,
  ) {
    const summary =
      end.state === "published"
        ? `${didWhat(claim)} ${claim.repo}#${end.pullRequest}${end.undone ? `. ${end.undone}` : ""}`
        : end.reason;
    try {
      await pause.answered(() =>
        options.report({
          idempotencyKey: `end:${digestOf(claim.workId).slice(-32)}:${claim.attempt}`,
          workId: claim.workId,
          attempt: claim.attempt,
          leaseId: claim.leaseId,
          resultKind: "terminal",
          outcome: OUTCOMES[end.state],
          evidenceRevision: claim.evidenceRevision,
          summary: summary.slice(0, 1_024),
          completedAtMs: endedAtMs,
        }),
      );
    } catch (error) {
      if (!OVER.has(codeOf(error))) throw error;
    }
  }

  /** Bring an attempt to its end and tell the hub, unless its signal is first. */
  async function finish(
    request: Pick<PublishRequest, "claim" | "signal">,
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
      const ended =
        publication.ended() ??
        publication.end(await end(publication, pause), now());
      await close(request, pause, ended);
      return ended.end;
    } catch (error) {
      if (error instanceof Interrupted) return undefined;
      throw error;
    }
  }

  async function resume(
    request: ResumeRequest,
    history: () => readonly EffectTry[],
    recover: () => Promise<void>,
  ) {
    const { claim } = request;
    return finish(
      request,
      (publication, pause) =>
        outcome(async () => {
          const prepared = savedApproval(
            claim,
            publication,
            history(),
          )?.prepared;
          if (
            !prepared ||
            !allowed(prepared) ||
            prepared.repo !== claim.repo ||
            prepared.baseSha !== claim.baseSha ||
            prepared.workId !== claim.workId ||
            prepared.attempt !== claim.attempt ||
            prepared.branch !== attemptBranch(claim.workId, claim.attempt)
          )
            throw person(publicationRefusals["destination-changed"]);
          const work = { request, publication, pause };
          await pause.answered(() => approvedHead(claim, prepared));
          for (;;) {
            const push = savedApproval(claim, publication, history())?.push;
            if (push?.step === "applied" && push.reported) break;
            if (
              !push ||
              push.code === DECIDED ||
              !["handed-over", "uncertain", "applied"].includes(push.step)
            )
              throw person(publicationRefusals["push-unproven"]);
            await pause.wait(
              {
                for: "hub",
                reason: "The Hub has yet to record the approved push",
              },
              "steady",
            );
            await recover();
            await unobstructed(work);
            await pause.answered(() => approvedHead(claim, prepared));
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
    publish: (request: PublishRequest) =>
      finish(request, (publication, pause) =>
        carry({ request, publication, pause }, request),
      ),

    canResume(
      request: Pick<ResumeRequest, "claim">,
      history: readonly EffectTry[],
    ) {
      try {
        return !!savedApproval(
          request.claim,
          publications.of(instanceId, request.claim),
          history,
        );
      } catch (error) {
        if (error instanceof PublicationProblem || error instanceof SyntaxError)
          return false;
        throw error;
      }
    },
    resume,

    /** Close an attempt at the hub that has nothing to publish. */
    fail: (request: Pick<PublishRequest, "claim" | "signal">, reason: string) =>
      finish(request, () => ({ state: "failed", reason })),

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
      const proof = await look(async () => {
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

/** One publication on its way. */
interface Work {
  readonly request: ResumeRequest;
  readonly publication: Publication;
  readonly pause: {
    readonly wait: (cause: Cause, pace: "steady" | "growing") => Promise<void>;
    readonly goOn: () => void;
    readonly answered: <T>(ask: () => Promise<T>) => Promise<T>;
  };
}

type AttemptRef = Pick<PublicationClaim, "workId" | "attempt">;

export type Publisher = ReturnType<typeof createPublisher>;
