// Scope: the host's publisher. It takes the patch and the text an attempt
// proposed and makes them one new branch and one draft pull request in the
// claimed repository. The agent has none of this: not the token, not the
// repository copy and no say in where the work goes.
import type { WorkResultRequest } from "@jig/protocol/contract";
import { HubRefusal } from "../enrollment/failure.ts";
import type {
  AppliedProof,
  AttemptLease,
  EffectOutcome,
  PublishEffect,
  PublisherEffects,
} from "./effects.ts";
import { attemptBranch } from "@jig/protocol/attempt-branch";
import { githubForge, type ShownPull } from "./forge.ts";
import { gitRepository } from "./git.ts";
import { PublicationProblem, Unanswered } from "./problem.ts";
import {
  digestOf,
  type Proposal,
  type PublicationClaim,
  readProposal,
} from "./proposal.ts";
import {
  type Ended,
  type EndedAt,
  openPublications,
  type Prepared,
  type Publication,
  repositoryDirectory,
} from "./publications.ts";
import {
  type PublisherSettings,
  readToken,
  SettingsProblem,
} from "./settings.ts";

export type WorkResult = WorkResultRequest["payload"];

export interface PublisherOptions {
  readonly instanceId: string;
  /** The private directory of the publisher, apart from every attempt's. */
  readonly directory: string;
  readonly settings: PublisherSettings;
  readonly effects: PublisherEffects;
  /** Give the hub a result. It answers a repeated one as it did the first. */
  readonly report: (result: WorkResult) => Promise<void>;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<unknown>;
}

export interface PublishRequest {
  readonly claim: PublicationClaim;
  readonly proposal: Proposal;
  /** Where the harness left the files the proposal names. */
  readonly files: string;
  /** The lease as the host last renewed it. */
  readonly lease: () => AttemptLease;
  /** Aborted when the attempt must stop or this program ends. Nothing is
   * handed over afterwards, and what was handed over runs to its end. */
  readonly signal: AbortSignal;
}

const RETRY_MS = 5_000;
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
]);
/** The evidence or the grant moved. It may settle as it was. */
const MOVED = new Set(["stale-revision", "stale-generation", "grant-stale"]);
/** The attempt is no longer this host's to publish. */
const OVER = new Set([
  "lease-lost",
  "lease-expired",
  "attempt-closed",
  "incarnation-fenced",
  "work-stopped",
]);

class Interrupted extends Error {
  override name = "Interrupted";
}

class Stopped extends Error {
  override name = "Stopped";
}

const codeOf = (error: unknown) =>
  error instanceof Error && "code" in error ? String(error.code) : "";

const passing = (error: unknown) =>
  error instanceof Unanswered || PASSING.has(codeOf(error));

const person = (reason: string) => new PublicationProblem("person", reason);

/** Whether to ask for an effect again, for want of an answer or because the
 * evidence moved. Throws when it has ended and did not happen. */
function mayStillSettle(
  outcome: EffectOutcome,
  what: string,
): "unanswered" | "moved" {
  switch (outcome.state) {
    case "applied":
    case "running":
      return "unanswered";
    case "refused": {
      const { reason } = outcome.proof as { reason?: string };
      throw person(`${what} was refused: ${reason ?? "no reason given"}`);
    }
    case "uncertain":
      throw person(`${what} may have happened, and nothing shows that it did`);
    case "absent":
    case "waiting-for-person":
      throw person(`${what} did not succeed`);
    case "not-started": {
      const { code } = outcome;
      if (OVER.has(code)) throw new Stopped(code);
      if (MOVED.has(code)) return "moved";
      if (PASSING.has(code)) return "unanswered";
      throw person(`The hub does not admit it: ${what} (${code})`);
    }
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
  });
  const allowed = ({ repo, forge }: Prepared) =>
    settings.repositories.includes(repo) &&
    forge.api === settings.forge.api &&
    forge.git === settings.forge.git;

  /** Repeat what changes nothing until it is answered. */
  async function answered<T>(
    signal: AbortSignal,
    ask: () => Promise<T>,
  ): Promise<T> {
    for (;;) {
      if (signal.aborted) throw new Interrupted();
      try {
        return await ask();
      } catch (error) {
        if (!passing(error)) throw error;
      }
      await sleep(RETRY_MS);
    }
  }

  async function prepare(
    { claim, proposal, files }: PublishRequest,
    publication: Publication,
  ): Promise<Prepared> {
    const { repo, baseSha } = claim;
    if (!settings.repositories.includes(repo))
      throw person(`This host's publisher settings do not name ${repo}`);
    const { patch, title, body } = readProposal(claim, proposal, files);
    const { git, forge } = places(repo);
    const baseBranch = await forge.defaultBranch();
    const branch = attemptBranch(claim.workId, claim.attempt);
    if (branch === baseBranch)
      throw person("The attempt's branch is the default branch");
    await git.prepare(baseBranch, baseSha);
    const preparedAtMs = now();
    const made = await git.commit({
      baseSha,
      patch,
      title,
      seconds: Math.floor(preparedAtMs / 1_000),
    });
    return publication.prepare({
      workId: claim.workId,
      attempt: claim.attempt,
      repo,
      forge: settings.forge,
      baseBranch,
      baseSha,
      branch,
      commit: made.sha,
      patchDigest: proposal.patchDigest,
      title,
      body,
      files: made.files,
      preparedAtMs,
    });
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
    const shown = await places(prepared.repo).forge.find(prepared);
    return shown && openedAs(shown);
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
        if (!passing(error)) throw error;
      }
      if (looks === LOOKS) return undefined;
      await sleep(RETRY_MS);
    }
  }

  /** Do one effect to its recorded end, or say why it cannot be done. */
  async function carryOut(
    request: PublishRequest,
    effect: PublishEffect,
    what: string,
    handOver: Parameters<PublisherEffects["perform"]>[2],
  ): Promise<object> {
    for (let moved = 0; moved < STALE_TRIES; ) {
      if (request.signal.aborted) throw new Interrupted();
      const outcome = await effects.perform(request.lease(), effect, () => {
        if (request.signal.aborted) throw new Interrupted();
        return handOver();
      });
      if (request.signal.aborted) throw new Interrupted();
      if (outcome.state === "applied" && outcome.reported) return outcome.proof;
      if (mayStillSettle(outcome, what) === "moved") moved += 1;
      await sleep(RETRY_MS);
    }
    throw person("The issue changed while the attempt worked on it");
  }

  async function push(request: PublishRequest, prepared: Prepared) {
    const { repo, branch, commit, patchDigest } = prepared;
    const { git } = places(repo);
    await carryOut(
      request,
      {
        effectKind: "git.push",
        target: {
          repo,
          branch,
          expectedHeadSha: null,
          expectedNewHeadSha: commit,
          patchDigest,
          bindingAuthorityGeneration: request.claim.authorityGeneration,
        },
      },
      `Pushing ${branch}`,
      async () => {
        const result = await git.create(branch, commit);
        if (result.kind === "refused")
          return {
            refused: {
              kind: "git-lease-rejected",
              refusedAtMs: now(),
              reason: result.reason || "The remote rejected the branch",
            },
          };
        const proof = await pushed(prepared);
        if (!proof) throw new Unanswered("The pushed branch is not there");
        return { applied: proof };
      },
    );
  }

  async function openPull(request: PublishRequest, prepared: Prepared) {
    const { repo, branch, baseBranch, title, body } = prepared;
    const { forge } = places(repo);
    const proof = await carryOut(
      request,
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
      async () => {
        const result = await forge.open(prepared);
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
    );
    return Number((proof as { forgeRecordId?: string }).forgeRecordId);
  }

  async function propose(request: PublishRequest, prepared: Prepared) {
    const { claim, proposal } = request;
    const result: WorkResult = {
      // The owner may turn the approval off while a proposal waits for it. That
      // is another report, and a key stands for one report.
      idempotencyKey: `proposal:${prepared.id}${settings.approval ? "" : ":unasked"}`,
      workId: claim.workId,
      attempt: claim.attempt,
      leaseId: claim.leaseId,
      resultKind: "proposal",
      outcome: "proposed",
      evidenceRevision: claim.evidenceRevision,
      patchDigest: prepared.patchDigest,
      ...(settings.approval ? { approvalId: prepared.id } : {}),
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
    await answered(request.signal, () => options.report(result));
  }

  async function approved(
    { signal }: PublishRequest,
    publication: Publication,
    { id }: Prepared,
  ) {
    while (settings.approval && !publication.approved(id)) {
      if (signal.aborted) throw new Interrupted();
      await sleep(RETRY_MS);
    }
  }

  async function work(
    request: PublishRequest,
    publication: Publication,
  ): Promise<Ended> {
    try {
      const prepared =
        publication.prepared() ??
        (await answered(request.signal, () => prepare(request, publication)));
      if (!allowed(prepared))
        throw person("The publication's destination is no longer configured");
      if (prepared.patchDigest !== request.proposal.patchDigest)
        throw person("The attempt already proposed another patch");
      await propose(request, prepared);
      await approved(request, publication, prepared);
      await push(request, prepared);
      const pullRequest = await openPull(request, prepared);
      return { state: "published", pullRequest };
    } catch (error) {
      if (error instanceof PublicationProblem)
        return { state: error.ends, reason: error.message };
      if (error instanceof SettingsProblem)
        return { state: "person", reason: error.message };
      if (error instanceof Stopped || OVER.has(codeOf(error)))
        return {
          state: "stopped",
          reason: error instanceof HubRefusal ? error.code : String(error),
        };
      throw error;
    }
  }

  /** Close the attempt at the hub. An attempt that is over stays as it is. */
  async function close(
    { claim, signal }: PublishRequest,
    { end, endedAtMs }: EndedAt,
  ) {
    const summary =
      end.state === "published"
        ? `Opened the draft pull request ${claim.repo}#${end.pullRequest}`
        : end.reason;
    try {
      await answered(signal, () =>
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

  return {
    /**
     * Publish one attempt and close it at the hub. Call it again with the same
     * request after a crash: it goes on where it was and publishes nothing
     * twice. `undefined` means the signal ended it before the attempt did.
     */
    async publish(request: PublishRequest): Promise<Ended | undefined> {
      const publication = publications.of(instanceId, request.claim);
      try {
        const ended =
          publication.ended() ??
          publication.end(await work(request, publication), now());
        await close(request, ended);
        return ended.end;
      } catch (error) {
        if (error instanceof Interrupted) return undefined;
        throw error;
      }
    },

    /** What the destination shows of an effect the ledger handed over before
     * this program last ended. Nothing, when it proves nothing. */
    async observe(effect: {
      readonly request: AttemptRef & PublishEffect;
    }): Promise<{ readonly applied: AppliedProof } | undefined> {
      const { request } = effect;
      const prepared = publications.of(instanceId, request).prepared();
      if (!prepared || !allowed(prepared)) return undefined;
      const proof = await look(() =>
        request.effectKind === "git.push" ? pushed(prepared) : opened(prepared),
      );
      return proof && { applied: proof };
    },
  };
}

type AttemptRef = Pick<PublicationClaim, "workId" | "attempt">;

export type Publisher = ReturnType<typeof createPublisher>;
