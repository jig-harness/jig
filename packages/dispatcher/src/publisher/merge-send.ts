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
import {
  onlyTokenFile,
  type PublisherSettings,
  readToken,
  SettingsProblem,
} from "./settings.ts";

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
  const publisherFile = onlyTokenFile(settings);
  const tokenFile = merge.tokenFile ?? publisherFile;
  let proofAt = -Infinity;
  let isolated = false;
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
    let token: string;
    let frontSecretDigest: string;
    try {
      token = readToken(tokenFile);
      frontSecretDigest = `sha256:${createHash("sha256").update(readToken(merge.frontSecretFile)).digest("hex")}`;
      if (merge.identity === "app" && token === readToken(publisherFile))
        throw new SettingsProblem(
          "The merge App must use a separate credential",
        );
      if (now() - proofAt >= 60_000) {
        isolated = await proveMergeIsolation(config, merge, tokenFile, signal);
        proofAt = now();
      }
    } catch (error) {
      await ask({ ...poll, isolated: false });
      throw error;
    }
    const forge = mergeGithub({
      api: settings.forge.api,
      identity: merge.identity,
      token: () => token,
    });
    await sendMergeTick(
      forge,
      ask,
      { ...poll, isolated, frontSecretDigest },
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
