// Scope: what carries out the effects of this host's attempts. The launch, the
// push and the pull request go through ONE ledger with one journal, so each is
// made at most once whatever ends this process.
import { join } from "node:path";
import { hubEffects } from "../effects/hub.ts";
import { openEffectJournal } from "../effects/journal.ts";
import { effectLedger } from "../effects/ledger.ts";
import { createPublisher } from "../publisher/publish.ts";
import { publisherDirectory } from "../publisher/publications.ts";
import { hubResults } from "../publisher/results.ts";
import { readSettings, readToken } from "../publisher/settings.ts";
import type { Finished, HostPorts } from "./attempt.ts";
import type { HostConfig } from "./config.ts";
import type { HostHub } from "./hub.ts";
import { pause } from "./lease.ts";
import { OUTPUT } from "./workspace.ts";

type Effects = Pick<HostPorts, "ledger" | "finish" | "refuses" | "over">;

/** What the publisher needs to know of a claim. */
function claimOf({ offer, grant }: Finished) {
  const { target } = offer;
  if (target.targetKind !== "pickup") return undefined;
  const { workId, attempt, leaseId, evidenceRevision, authorityGeneration } =
    grant;
  return {
    workId,
    attempt,
    leaseId,
    evidenceRevision,
    authorityGeneration,
    repo: offer.repo,
    baseSha: target.baseSha,
  };
}

/** Why an answer holds no change to publish. */
const whyNothing = (
  answer: Exclude<Finished["answer"], { kind: "proposed" }>,
) =>
  answer.kind === "refused"
    ? `${answer.code}: ${answer.reason}`
    : "The harness ended without an answer";

/** Throws when the publisher's settings or its token cannot be used, because
 * work that nobody can publish is better not started. */
export function hostEffects(
  config: Pick<HostConfig, "instance" | "state" | "publisherFile">,
  hostId: string,
  hub: HostHub,
  { now }: HostPorts["clock"],
  log: HostPorts["log"],
): Effects {
  const { instance: instanceId, state } = config;
  const settings = readSettings(config.publisherFile);
  readToken(settings.tokenFile);
  const ledger = effectLedger({
    journal: openEffectJournal(
      join(state, `${instanceId}.effects.sqlite`),
      join(state, "guard", `${instanceId}.handed-over`),
      { instanceId, hostId },
    ),
    hub: hubEffects(hub.client, hub.self),
    identity: () => ({ instanceId, hostId, ...hub.self() }),
    now,
    /** Of a launch the ledger knows itself whether it can still run. */
    async observe(effect) {
      const { request } = effect;
      return request.effectKind === "git.push" ||
        request.effectKind === "forge.write"
        ? await publisher.observe({ request } as Published)
        : undefined;
    },
  });
  const publisher = createPublisher({
    instanceId,
    directory: publisherDirectory(state),
    settings,
    effects: ledger,
    report: hubResults(hub.client, hub.self),
    now,
    sleep: (ms, signal = new AbortController().signal) => pause(ms, signal),
    waits: ({ workId, attempt }, cause) =>
      log("waiting", { workId, attempt, ...cause }),
  });

  return {
    ledger: {
      ...ledger,
      /** An effect whose end could not be looked for is named, and the others
       * go on. */
      async recover() {
        for (const { effect, error } of await ledger.recover())
          if (error !== undefined) {
            const { workId, attempt, effectKind } = effect.request;
            const reason = String(error);
            log("recovery-failed", { workId, attempt, effectKind, reason });
          }
      },
    },
    refuses: ({ repo }) =>
      settings.repositories.includes(repo)
        ? undefined
        : "The publisher's settings do not name the repository",
    over: ({ workId, attempt }) => publisher.over({ workId, attempt }),
    async finish(finished) {
      const claim = claimOf(finished);
      if (!claim) return;
      const { answer, grant, root, signal, obstacle, recheck } = finished;
      const { workId, attempt } = claim;
      const ended =
        answer.kind === "proposed"
          ? await publisher.publish({
              claim,
              proposal: answer.proposal,
              files: join(root, OUTPUT),
              lease: () => grant,
              obstacle,
              recheck,
              signal,
            })
          : await publisher.fail({ claim, signal }, whyNothing(answer));
      if (ended) log("finished", { workId, attempt, ...ended });
    },
  };
}

type Published = Parameters<ReturnType<typeof createPublisher>["observe"]>[0];
