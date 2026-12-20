import {
  isPublisherMergeReply,
  type PublisherMergeReply,
  type PublisherMergeRequest,
} from "@jig/protocol/contract";
import { randomId } from "../enrollment/hub-client.ts";
import type { HostHub } from "../host/hub.ts";
import type { HostConfig } from "../host/config.ts";
import { mergeGithub, type Target } from "./merge-github.ts";
import { proveMergeIsolation } from "./merge-proof.ts";
import {
  type PublisherSettings,
  readToken,
  SettingsProblem,
} from "./settings.ts";

type Ask = (
  payload: PublisherMergeRequest["payload"],
) => Promise<PublisherMergeReply["payload"]>;
type Forge = ReturnType<typeof mergeGithub>;

/** Called by the host while its attempt slot is idle. No agent or attempt
 * lease is used. A consumed but unanswered send comes back only as verify. */
export function publisherMergeCycle(
  config: HostConfig,
  settings: PublisherSettings,
  hub: HostHub,
  now: () => number,
) {
  const merge = settings.merge;
  if (!merge) return undefined;
  const tokenFile = merge.tokenFile ?? settings.tokenFile;
  const forge = mergeGithub({
    api: settings.forge.api,
    identity: merge.identity,
    token: () => {
      const token = readToken(tokenFile);
      if (merge.identity === "app" && token === readToken(settings.tokenFile))
        throw new SettingsProblem(
          "The merge App must use a separate credential",
        );
      return token;
    },
  });
  let proofAt = -Infinity;
  let isolated = false;
  return async (signal: AbortSignal) => {
    if (now() - proofAt >= 60_000) {
      isolated = await proveMergeIsolation(config, merge, tokenFile);
      proofAt = now();
    }
    const ask: Ask = async (payload) => {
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
        { signal },
      );
      return result.payload;
    };
    await sendMergeTick(
      forge,
      ask,
      {
        step: "poll",
        identity: merge.identity,
        repositories: [...new Set(settings.repositories)],
        isolated,
      },
      signal,
    );
  };
}

async function observe(
  forge: Forge,
  ask: Ask,
  target: Target,
  reservation: string,
) {
  const outcome = await forge.observe(target);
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
) {
  let offer = await ask(poll);
  if (offer.step === "verify") {
    await observe(forge, ask, offer.target, offer.reservation);
    if (poll.repositories.length === 1 || signal.aborted) return;
    offer = await ask({ ...poll, skipRepository: offer.target.repo });
  }
  if (offer.step !== "prepare" || !poll.isolated || signal.aborted) return;
  const { target } = offer;
  const { requestId } = target;
  const read = await forge.inspect(target);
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
  const started = performance.now();
  const admitted = await ask({
    step: "consume",
    requestId,
    reservation,
    evidence: read.evidence,
  });
  if (
    admitted.step !== "admitted" ||
    admitted.reservation !== reservation ||
    signal.aborted
  )
    return;
  await handoff(
    forge,
    ask,
    target,
    reservation,
    read.evidence,
    started,
    signal,
  );
}

async function handoff(
  forge: Forge,
  ask: Ask,
  target: Target,
  reservation: string,
  evidence: string,
  started: number,
  signal: AbortSignal,
) {
  const { requestId } = target;
  // This is the last read before the single, head-pinned HTTP handoff.
  const final = await forge.inspect(target);
  if (final.kind === "access-ended") {
    await ask({
      step: "settle",
      requestId,
      reservation,
      outcome: { kind: "access-ended" },
    });
    return;
  }
  if (
    final.kind !== "ready" ||
    final.evidence !== evidence ||
    performance.now() - started > 25_000 ||
    signal.aborted
  ) {
    await ask({
      step: "settle",
      requestId,
      reservation,
      outcome: { kind: "not-sent" },
    });
    return;
  }
  const outcome = await forge.send(target);
  if (outcome) {
    await ask({ step: "settle", requestId, reservation, outcome });
    return;
  }
  await observe(forge, ask, target, reservation);
}
