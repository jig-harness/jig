import { createHash } from "node:crypto";
import {
  isPublisherMergeReply,
  type PublisherMergeReply,
  type PublisherMergeRequest,
} from "@jig/protocol/contract";
import { randomId } from "@jig/protocol/hub-client";
import type { HostHub } from "../host/hub.ts";
import type { HostConfig } from "../host/config.ts";
import { mergeGithub, type Target } from "./merge-github.ts";
import { proveMergeIsolation } from "./merge-proof.ts";
import type { MergeSettings } from "./merge-settings.ts";
import { ownerOf, SettingsProblem } from "./owner-files.ts";
import { type PublisherSettings, readToken } from "./settings.ts";

type Ask = (
  payload: PublisherMergeRequest["payload"],
  requestSignal?: AbortSignal,
) => Promise<PublisherMergeReply["payload"]>;
type Forge = ReturnType<typeof mergeGithub>;
type Log = (event: string, details: object) => void;

/** What the owner of the host needs to find one merge on GitHub. */
const named = ({ requestId, repo, prNumber, headSha }: Target) => ({
  requestId,
  repo,
  prNumber,
  headSha,
});

/** An owner's merge token, which no other owner and no publisher has. */
async function mergeToken(
  settings: PublisherSettings,
  merge: MergeSettings,
  owner: string,
): Promise<string> {
  const token = readToken(merge.tokenFiles[owner] ?? "");
  if (merge.identity === "publisher") return token;
  const own = readToken(settings.tokenFiles[owner] ?? "");
  // A file of another owner without a usable token turns off only that owner.
  const others = await Promise.allSettled(
    [settings.tokenFiles, merge.tokenFiles]
      .flatMap((files) => Object.entries(files))
      .filter(([name]) => name !== owner)
      .map(async ([, file]) => readToken(file)),
  );
  if (
    token === own ||
    others.some((read) => read.status === "fulfilled" && read.value === token)
  )
    throw new SettingsProblem(
      "The merge App must use a separate credential for each owner",
    );
  return token;
}

interface OwnerState {
  /** Undefined while the owner's token cannot be used. */
  readonly token?: string;
  /** Why the owner gets no merge. */
  readonly problem?: string;
}

/** Reads each owner's merge token and proves once a minute that no agent can
 * reach it. One owner's problem leaves the others as they are. */
function ownerStates(
  config: HostConfig,
  settings: PublisherSettings,
  merge: MergeSettings,
  now: () => number,
  log: Log,
) {
  const proofs = new Map<string, { at: number; isolated: boolean }>();
  const said = new Map<string, string>();
  async function stateOf(
    owner: string,
    file: string,
    signal: AbortSignal,
  ): Promise<OwnerState> {
    let token: string | undefined;
    try {
      token = await mergeToken(settings, merge, owner);
      let proof = proofs.get(owner);
      if (!proof || now() - proof.at >= 60_000) {
        const isolated = await proveMergeIsolation(config, merge, file, signal);
        proof = { at: now(), isolated };
        proofs.set(owner, proof);
      }
      if (proof.isolated) return { token };
      return {
        token,
        problem: "An agent could reach the merge credential or the dashboard",
      };
    } catch (error) {
      const problem =
        error instanceof SettingsProblem
          ? error.message
          : "The proof of isolation could not run";
      return { ...(token === undefined ? {} : { token }), problem };
    }
  }
  return async (signal: AbortSignal) =>
    new Map(
      await Promise.all(
        Object.entries(merge.tokenFiles).map(async ([owner, file]) => {
          const state = await stateOf(owner, file, signal);
          const { problem = "" } = state;
          if (said.get(owner) !== problem && !signal.aborted) {
            said.set(owner, problem);
            if (problem) log("merge-off", { owner, reason: problem });
            else log("merge-ready", { owner });
          }
          return [owner, state] as const;
        }),
      ),
    );
}

/** Called by the host while its attempt slot is idle. No agent or attempt
 * lease is used. A consumed but unanswered send comes back only as verify. */
export function publisherMergeCycle(
  config: HostConfig,
  settings: PublisherSettings,
  hub: HostHub,
  now: () => number,
  log: Log,
) {
  const merge = settings.merge;
  if (!merge) return undefined;
  const readOwners = ownerStates(config, settings, merge, now, log);
  let nextRepository = 0;
  const cursors = new Map<string, string>();
  const repositories = [...new Set(settings.repositories)];
  return async (signal: AbortSignal) => {
    const ask: Ask = async (payload, requestSignal = signal) => {
      const result = await hub.client.signed(
        "/v1/merge/send",
        {
          kind: "merge.send",
          v: 1,
          id: randomId(),
          payload,
        } as PublisherMergeRequest,
        hub.self(),
        isPublisherMergeReply,
        { signal: requestSignal },
      );
      const reply = result.payload;
      const repo = payload.step === "poll" ? payload.forRepository : undefined;
      if (repo) {
        const next =
          reply.step === "prepare" || reply.step === "verify"
            ? reply.target.requestId
            : reply.step === "idle"
              ? reply.nextRequestId
              : undefined;
        if (next) cursors.set(repo, next);
        else cursors.delete(repo);
      }
      return reply;
    };
    const forRepository = repositories[nextRepository];
    const afterRequestId = forRepository && cursors.get(forRepository);
    const poll = {
      step: "poll",
      identity: merge.identity,
      dashboardOrigin: merge.dashboardOrigin,
      repositories,
      ...(forRepository ? { forRepository } : {}),
      ...(afterRequestId ? { afterRequestId } : {}),
    } as const;
    nextRepository = (nextRepository + 1) % repositories.length;
    let frontSecretDigest: string;
    try {
      frontSecretDigest = `sha256:${createHash("sha256").update(readToken(merge.frontSecretFile)).digest("hex")}`;
    } catch (error) {
      await ask({ ...poll, isolated: false });
      throw error;
    }
    const owners = await readOwners(signal);
    // The hub offers merges only in the repositories it is told of here.
    const ready = repositories.filter((repo) => {
      const owner = owners.get(ownerOf(repo));
      return owner !== undefined && owner.problem === undefined;
    });
    const forge = mergeGithub({
      api: settings.forge.api,
      identity: merge.identity,
      token(repo) {
        const token = owners.get(ownerOf(repo))?.token;
        if (token === undefined)
          throw new SettingsProblem(`No merge token can be used for ${repo}`);
        return token;
      },
    });
    await sendMergeTick(
      forge,
      ask,
      ready.length
        ? { ...poll, repositories: ready, isolated: true, frontSecretDigest }
        : { ...poll, isolated: false, frontSecretDigest },
      signal,
      log,
      now,
    );
  };
}

async function observe(
  forge: Forge,
  ask: Ask,
  target: Target,
  reservation: string,
  signal: AbortSignal,
  log: Log,
) {
  const outcome = await forge.observe(target, signal);
  log(`merge-${outcome?.kind ?? "unconfirmed"}`, named(target));
  if (outcome)
    await ask({
      step: "settle",
      requestId: target.requestId,
      reservation,
      outcome,
    });
}

export async function sendMergeTick(
  forge: Forge,
  ask: Ask,
  poll: Extract<PublisherMergeRequest["payload"], { step: "poll" }>,
  signal: AbortSignal,
  log: Log = () => undefined,
  now: () => number = Date.now,
) {
  const attempt = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
  const offer = await ask(poll);
  if (offer.step === "verify") {
    await observe(forge, ask, offer.target, offer.reservation, attempt, log);
    return;
  }
  if (offer.step !== "prepare" || !poll.isolated || signal.aborted) return;
  const { target } = offer;
  if (!poll.repositories.includes(target.repo)) return;
  const { requestId } = target;
  const read = await forge.inspect(target, attempt);
  if (read.kind === "access-ended") {
    await ask({ step: "access-ended", requestId });
    return;
  }
  if (read.kind !== "ready") return;
  const reserved = await ask({
    step: "reserve",
    requestId,
    evidence: read.evidence,
  });
  if (reserved.step !== "reserved") return;
  const { reservation } = reserved;
  if (signal.aborted) return;
  // The monotonic clock stops while the machine sleeps, so the wall clock is
  // checked as well: a host that wakes late must not send.
  const started = { monotonic: performance.now(), wall: now() };
  const admitted = await ask({
    step: "consume",
    requestId,
    reservation,
    evidence: read.evidence,
  });
  if (admitted.step !== "admitted" || admitted.reservation !== reservation)
    return;
  await handoff(
    forge,
    ask,
    target,
    reservation,
    read.evidence,
    started,
    attempt,
    log,
    now,
  );
}

async function handoff(
  forge: Forge,
  ask: Ask,
  target: Target,
  reservation: string,
  evidence: string,
  started: { readonly monotonic: number; readonly wall: number },
  signal: AbortSignal,
  log: Log,
  now: () => number,
) {
  const { requestId } = target;
  // This is the last read before the single, head-pinned HTTP handoff.
  const final = signal.aborted
    ? ({ kind: "waiting" } as const)
    : await forge.inspect(target, signal);
  if (final.kind === "access-ended") {
    await ask(
      {
        step: "settle",
        requestId,
        reservation,
        outcome: { kind: "access-ended" },
      },
      AbortSignal.timeout(2_000),
    );
    return;
  }
  if (
    final.kind !== "ready" ||
    final.evidence !== evidence ||
    performance.now() - started.monotonic > 25_000 ||
    now() - started.wall > 25_000 ||
    signal.aborted
  ) {
    await ask(
      {
        step: "settle",
        requestId,
        reservation,
        outcome: { kind: "not-sent" },
      },
      AbortSignal.timeout(2_000),
    );
    return;
  }
  log("merge-sending", named(target));
  const outcome = await forge.send(target, signal);
  if (outcome) {
    log(`merge-${outcome.kind}`, named(target));
    await ask({ step: "settle", requestId, reservation, outcome });
    return;
  }
  await observe(forge, ask, target, reservation, signal, log);
}
