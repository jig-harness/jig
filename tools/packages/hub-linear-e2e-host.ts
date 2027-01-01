// Scope: real killable host/publisher child process for Linear end-to-end
// crash/SIGKILL tests. Connects over HTTP to the real Hub, stand-in Linear, and
// stand-in GitHub servers using the real hostEffects, effectLedger, and publisher.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { HostClock } from "../../packages/protocol/src/hub-client.ts";
import { hostLifecycle } from "../../packages/dispatcher/src/enrollment/lifecycle.ts";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import {
  type HostConfig,
  parseHostConfig,
} from "../../packages/dispatcher/src/host/config.ts";
import { readMerge } from "../../packages/dispatcher/src/host/followup.ts";
import { type Grant, hostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { hostEffects } from "../../packages/dispatcher/src/host/publication.ts";
import {
  type Offer,
  openSlots,
  type Slot,
} from "../../packages/dispatcher/src/host/slot.ts";
import { trackerOf } from "../../packages/dispatcher/src/host/tracker-port.ts";
import { measuredIn } from "../../packages/dispatcher/src/host/usage.ts";
import {
  attemptWorkspace,
  OUTPUT,
} from "../../packages/dispatcher/src/host/workspace.ts";
import { digestOf } from "../../packages/dispatcher/src/publisher/proposal.ts";
import { isRecord } from "../../plugin/shared/guards.ts";
import { HubFixtureError } from "./hub-server-data.ts";

interface HostInput {
  readonly mode: "pickup" | "followup" | "recover";
  readonly configFile: string;
  readonly hostPackage: string;
  readonly patchFile?: string;
  readonly draftTitle?: string;
  readonly draftBody?: string;
  readonly snapshotOut?: string;
  readonly followupComment?: string;
  readonly followupSummary?: string;
  readonly followupStatus?: "settled" | "skipped";
  readonly followupTransition?: boolean;
  readonly followupExtraUpdates?: readonly Record<string, unknown>[];
  readonly maxSleepMs?: number;
}

const clock: HostClock = {
  now: () => Temporal.Now.instant().epochMilliseconds,
  sleep,
};

const log = (event: string, details?: object) =>
  console.log(JSON.stringify({ event, ...details }));

const usage = () => ({
  inputTokens: 10,
  outputTokens: 5,
  tokenBreakdown: [
    {
      provider: "anthropic",
      model: "claude-opus-5-5",
      inputTokens: 10,
      outputTokens: 5,
      startedAtMs: clock.now() - 100,
      endedAtMs: clock.now(),
    },
  ],
});

function readInput(path: string): HostInput {
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(raw)) throw new HubFixtureError("Invalid host input");
  return raw as unknown as HostInput;
}

type Effects = ReturnType<typeof hostEffects>;
type Hub = ReturnType<typeof hostHub>;

async function runRecover(
  state: ReturnType<typeof openEnrollmentState>,
  hostPackage: string,
  hub: Hub,
  slot: Slot,
  effects: Effects,
  signal: AbortSignal,
) {
  const host = hostLifecycle(state, hostPackage, clock);
  const restarted = await host.restart();
  hub.speakAs(restarted.incarnation);
  await effects.ledger?.recover();

  const held = slot.read();
  if (!held || held.phase === "claiming") return;
  const resume = held.phase === "launched" ? effects.resume(held) : undefined;
  if (resume) {
    await resume({
      signal,
      proposed: () => undefined,
      obstacle: () => undefined,
      recheck: () => undefined,
    });
    await hub.release(held.grant, "completed");
    slot.clear();
    log("resumed-and-released", {
      workId: held.grant.workId,
      attempt: held.grant.attempt,
    });
    return;
  }
  await effects.ledger?.recover();
  try {
    await hub.release(
      held.grant,
      held.phase === "granted" ? "refused-before-launch" : "host-shutdown",
    );
  } catch {
    // Already released or closed.
  }
  slot.clear();
  log("recovered-and-released", {
    workId: held.grant.workId,
    attempt: held.grant.attempt,
  });
}

async function runPickup(
  input: HostInput,
  config: HostConfig,
  offer: Offer,
  grant: Grant,
  slot: Slot,
  effects: Effects,
  hub: Hub,
  signal: AbortSignal,
) {
  const root = join(config.attempts, grant.leaseId);
  const files = join(config.unpublished, grant.leaseId);
  mkdirSync(files, { recursive: true, mode: 0o700 });
  const tracker = trackerOf(effects, grant.workId);
  const claim = {};
  await tracker?.claim(offer, grant, signal, claim, () =>
    slot.write({ phase: "granted", offer, grant, claim }),
  );
  const issue = await tracker?.readIssue(
    grant.workId,
    offer.repo,
    { signal, timeoutMs: 15_000 },
    { openOnly: true },
  );
  if (!issue) throw new HubFixtureError("Missing issue reader");
  const ws = attemptWorkspace(
    config.git,
    config.repositories[offer.repo] ?? "",
    root,
    [],
  );
  mkdirSync(join(root, OUTPUT), { recursive: true, mode: 0o700 });
  mkdirSync(join(root, "snapshots"), { recursive: true, mode: 0o700 });
  const frozen = ws.freeze("1", offer, grant, { tracker: issue }, clock.now());
  if (input.snapshotOut)
    writeFileSync(input.snapshotOut, JSON.stringify(frozen.snapshot));

  slot.write({ phase: "launched", offer, grant });
  const patchBytes = readFileSync(input.patchFile ?? "");
  const draftBytes = Buffer.from(
    JSON.stringify({
      title: input.draftTitle ?? "Fix issue",
      body: input.draftBody ?? "Fixes the issue.",
      draft: true,
    }),
  );
  writeFileSync(join(files, "a.patch"), patchBytes);
  // As the harness leaves it.
  writeFileSync(
    join(root, "usage.json"),
    JSON.stringify({
      schema: "jig-attempt-usage/v1",
      workId: grant.workId,
      attempt: grant.attempt,
      stage: "pickup.execute",
      coverage: "complete",
      includesChildren: true,
      usage: usage(),
    }),
  );
  writeFileSync(join(files, "pr.json"), draftBytes);
  await effects.finish({
    offer,
    grant,
    answer: {
      kind: "proposed",
      proposal: {
        workId: grant.workId,
        attempt: grant.attempt,
        evidenceRevision: grant.evidenceRevision,
        patchDigest: digestOf(patchBytes),
        proposedBranch: "main",
        summary: "Implemented fix.",
        artifacts: [
          {
            artifactId: "patch",
            kind: "patch",
            relativePath: "a.patch",
            digest: digestOf(patchBytes),
            sizeBytes: patchBytes.byteLength,
          },
          {
            artifactId: "pr",
            kind: "pr-draft",
            relativePath: "pr.json",
            digest: digestOf(draftBytes),
            sizeBytes: draftBytes.byteLength,
          },
        ],
        usage: usage(),
      },
    },
    measured: measuredIn(root, grant),
    files,
    signal,
    obstacle: () => undefined,
    recheck: () => undefined,
  });
  await hub.release(grant, "completed");
  slot.clear();
  log("done", { workId: grant.workId, attempt: grant.attempt });
}

async function runFollowup(
  input: HostInput,
  config: HostConfig,
  offer: Offer,
  grant: Grant,
  slot: Slot,
  effects: Effects,
  hub: Hub,
  signal: AbortSignal,
) {
  if (offer.target.targetKind !== "followup") return;
  const files = join(config.unpublished, grant.leaseId);
  mkdirSync(files, { recursive: true, mode: 0o700 });
  const evidence = await readMerge(
    { ...config, ownIssues: effects.ownIssues },
    offer.repo,
    offer.target,
    { signal, timeoutMs: 15_000 },
    effects.linear?.readIssue,
  );
  if (input.snapshotOut)
    writeFileSync(input.snapshotOut, JSON.stringify(evidence));
  const { tracker } = evidence;
  if (!tracker)
    throw new HubFixtureError("Missing tracker evidence for followup");

  slot.write({ phase: "launched", offer, grant });
  const arms = [
    { armId: "tracker", status: input.followupStatus ?? "settled" },
    { armId: "deferrals", status: "settled" },
  ] as const;
  const verdictBytes = Buffer.from(
    JSON.stringify({
      mergeSha: offer.target.mergeSha,
      settledArms: arms,
      summary: input.followupSummary ?? "Merged cleanly.",
    }),
  );
  const updateBytes = Buffer.from(
    JSON.stringify({
      updates: [
        {
          sourceInstanceId: tracker.sourceInstanceId,
          itemId: tracker.itemId,
          action: "comment",
          comment: input.followupComment ?? "Delivered on main.",
        },
        ...(input.followupTransition === false
          ? []
          : [
              {
                sourceInstanceId: tracker.sourceInstanceId,
                itemId: tracker.itemId,
                action: "state-transition",
                state: "closed",
              },
            ]),
        ...(input.followupExtraUpdates ?? []),
        {
          sourceInstanceId: tracker.sourceInstanceId,
          itemId: tracker.itemId,
          action: "create-followup",
          title: "Deferred item",
          comment: "Left for later.",
        },
      ],
    }),
  );
  writeFileSync(join(files, "verdict.json"), verdictBytes);
  writeFileSync(join(files, "update.json"), updateBytes);
  await effects.finish({
    offer,
    grant,
    answer: {
      kind: "proposed",
      proposal: {
        workId: grant.workId,
        attempt: grant.attempt,
        evidenceRevision: grant.evidenceRevision,
        settledArms: arms
          .filter((arm) => arm.status === "settled")
          .map((arm) => arm.armId),
        summary: input.followupSummary ?? "Merged cleanly.",
        artifacts: [
          {
            artifactId: "verdict",
            kind: "followup-verdict",
            relativePath: "verdict.json",
            digest: digestOf(verdictBytes),
            sizeBytes: verdictBytes.byteLength,
          },
          {
            artifactId: "update",
            kind: "tracker-update",
            relativePath: "update.json",
            digest: digestOf(updateBytes),
            sizeBytes: updateBytes.byteLength,
          },
        ],
        usage: usage(),
      },
    },
    files,
    signal,
    obstacle: () => undefined,
    recheck: () => undefined,
  });
  await hub.release(grant, "completed");
  slot.clear();
  log("done", { workId: grant.workId, attempt: grant.attempt });
}

async function run() {
  const input = readInput(process.argv[2] ?? "");
  const rawConfig: unknown = JSON.parse(readFileSync(input.configFile, "utf8"));
  const config = parseHostConfig(rawConfig);
  const state = openEnrollmentState(config.state, config.instance);
  const hub = hostHub(state, clock);
  const slots = openSlots(
    join(config.state, `${config.instance}.attempts`),
    join(config.state, `${config.instance}.attempt.json`),
  );
  const slot = slots.held()[0] ?? slots.open();
  const publisherSleep =
    input.maxSleepMs === undefined
      ? undefined
      : (ms: number, waitSignal?: AbortSignal) =>
          sleep(
            Math.min(ms, input.maxSleepMs ?? ms),
            undefined,
            waitSignal ? { signal: waitSignal } : undefined,
          );
  const effects = hostEffects(
    config,
    state.current().hostId,
    hub,
    clock,
    log,
    publisherSleep,
  );
  const { signal } = new AbortController();

  if (input.mode === "recover") {
    await runRecover(state, input.hostPackage, hub, slot, effects, signal);
    return;
  }

  hub.speakAs(state.current().incarnation);
  await effects.ledger?.recover();

  const batch = await hub.feed(null, signal);
  const offered = batch.events.find((e) => e.kind === "work.offered");
  if (offered?.kind !== "work.offered") {
    log("no-offer");
    return;
  }
  const offer = offered.payload;
  const refused = effects.refuses?.(offer);
  if (refused) {
    log("refused", { workId: offer.workId, reason: refused });
    return;
  }

  const asked = {
    idempotencyKey: `claim:${crypto.randomUUID()}`,
    offerId: offer.offerId,
    workId: offer.workId,
    expectedEvidenceRevision: offer.evidenceRevision,
    evaluationGeneration: offer.evaluationGeneration,
    grantRevision: offer.grantRevision,
  };
  slot.write({ phase: "claiming", offer, claim: asked });
  const grant = await hub.claim(asked);
  slot.write({ phase: "granted", offer, grant });

  if (input.mode === "pickup" && offer.target.targetKind === "pickup")
    await runPickup(input, config, offer, grant, slot, effects, hub, signal);
  else if (input.mode === "followup")
    await runFollowup(input, config, offer, grant, slot, effects, hub, signal);
}

await run();
