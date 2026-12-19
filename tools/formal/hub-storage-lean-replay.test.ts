import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import type { LocalBurnAttestation } from "../../packages/protocol/src/contract/entry.ts";
import {
  type AdmissionReceipt,
  burnAttestationBytes,
  type EffectAttempt,
  type KeyedWorkClaim,
  type RecoveredHubStorage,
  recoverHubStorage,
} from "../../packages/hub/src/storage/index.ts";
import {
  canonicalDigest,
  journalGenesis,
} from "../../packages/hub/src/storage/burn.ts";
import { branch, grant, observation } from "../design/hub-storage-fixture.ts";
import {
  chainLink,
  initial,
  offerToRunner,
  recoveryFixture,
  runner,
  target,
} from "../design/hub-storage-recovery-fixture.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import {
  type HubControl,
  type HubScenario,
  parseHubAdmissionVectors,
} from "./hub-admission-vectors.ts";

const vectors = parseHubAdmissionVectors(
  await Bun.file(
    new URL("../../formal/vectors/hub-admission.json", import.meta.url),
  ).json(),
);

const cases = {
  anyGrant: { safe: "widened_grant_live_lease", disagreement: 3 },
  rivalAfterExpiry: { safe: "rival_after_lease_expiry", disagreement: 7 },
  regrantOnRecover: { safe: "lost_reply_crash_recover", disagreement: 8 },
  bareReadSettles: { safe: "uncertain_bare_read", disagreement: 7 },
} satisfies Record<HubControl["fault"], { safe: string; disagreement: number }>;

const hex = (id: number) => id.toString(16).padStart(32, "0");
const required = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error("Missing Lean replay input");
  return value;
};

function decisionName(decision: HubScenario["steps"][number]["decision"]) {
  return decision.kind === "refused"
    ? `refused:${decision.code}`
    : decision.kind;
}

function adapterDecision(
  result: { ok: true } | { ok: false; code: string },
  accepted: string,
) {
  if (result.ok) return accepted;
  return `refused:${result.code === "exclusive-target-conflict" ? "exclusivity-held" : result.code}`;
}

async function rivalClaim(
  hub: RecoveredHubStorage,
  nowMs: number,
  event: HubScenario["steps"][number]["event"],
): Promise<KeyedWorkClaim> {
  const hostId = hex(required(event.host));
  const grantRevision = required(event.grantRevision);
  expect(
    await hub.recordDirectoryGrant({ ...grant, subject: hostId }),
  ).toMatchObject({ ok: true });
  expect(
    await hub.applyDirectoryGrant({
      subject: hostId,
      revision: grantRevision,
      destination: "work",
    }),
  ).toMatchObject({ ok: true });
  const workId = `work-${required(event.attempt)}`;
  const expiresAtMs = nowMs + 500;
  expect(
    await hub.recordWorkOffer({
      ...runner,
      hostId,
      grantRevision,
      workId,
      offerId: workId,
      target: "target",
      evidenceRevision: 1,
      evaluation: 1,
      remaining: 1,
      expiresAtMs,
      targets: [branch],
      inputs: [
        {
          partition: trackerPartition(observation.sourceInstanceId),
          target: JSON.stringify([null, observation.itemId]),
          watermark: 1,
        },
      ],
    }),
  ).toMatchObject({ ok: true });
  return {
    ...runner,
    nowMs,
    hostId,
    grantRevision,
    workId,
    offerId: workId,
    authorityGeneration: 1,
    expectedEvidenceRevision: 1,
    evaluationGeneration: 1,
    id: workId,
    leaseId: `lease-${workId}`,
    expiresAtMs,
  };
}

/** Replay the Hub boundary. Host-local handoff and launch are driver actions. */
async function runAdmission(scenario: HubScenario) {
  using f = recoveryFixture();
  let nowMs = 200;
  const open = async (expectedFence: typeof initial) => {
    const result = await recoverHubStorage(f.config, {
      log: f.anchor,
      coordinator: f.anchor,
      expectedFence,
      reason: "reconcile",
      now: () => nowMs,
    });
    if (!result.ok) throw new Error(result.code);
    return result.value;
  };
  let hub = await open(initial);
  const decisions: string[] = [];
  const effects: { state: string; invocation: string | null }[][] = [];
  const receipts: number[] = [];
  let original: KeyedWorkClaim | undefined;
  let reservation: (EffectAttempt & { reservationId: string }) | undefined;
  let receipt: AdmissionReceipt | undefined;
  let issued = 0;
  let delivered = false;
  let handoff = false;
  let pending: ReturnType<typeof chainLink> | undefined;
  let burned: ReturnType<typeof chainLink> | undefined;
  let activeRevision = 1;
  const journal = {
    instanceId: initial.instanceId,
    hostId: runner.hostId,
    incarnation: runner.boot,
  };
  const key = generateKeyPairSync("ed25519");
  try {
    for (const [stepNumber, { event }] of scenario.steps.entries()) {
      let decision: string;
      switch (event.op) {
        case "work.claim": {
          const claim = original
            ? await rivalClaim(hub, nowMs, event)
            : await offerToRunner(hub, runner);
          const result = await hub.claimWork(claim);
          if (!original && result.ok) original = claim;
          decision = adapterDecision(result, "claimed");
          break;
        }
        case "effect.reserve": {
          const claim = required(original);
          if (event.effectKind !== "launch")
            throw new Error("The replay needs a launch reservation");
          const spec = {
            workId: claim.workId,
            attempt: required(event.attempt),
            effectKind: event.effectKind,
            target,
          };
          const reservationId = hex(0);
          const result = await hub.reserveEffect({
            ...claim,
            ...spec,
            reservationId,
            id: "reserve",
            idempotencyKey: "reserve",
            effectDigest: canonicalDigest(spec),
            exclusiveTargets: [branch],
            evidenceDeadlineAtMs: 890,
          });
          if (result.ok)
            reservation = { ...claim, attempt: spec.attempt, reservationId };
          decision = adapterDecision(result, "reserved");
          break;
        }
        case "grant.issue": {
          activeRevision += 1;
          const next = {
            ...grant,
            subject: runner.hostId,
            revision: activeRevision,
          };
          expect(await hub.recordDirectoryGrant(next)).toMatchObject({
            ok: true,
          });
          decision = adapterDecision(
            await hub.applyDirectoryGrant({
              subject: runner.hostId,
              revision: activeRevision,
              destination: "work",
            }),
            "ack",
          );
          break;
        }
        case "effect.consume": {
          const reserved = required(reservation);
          const invocationId = hex(required(event.invocation));
          const link = chainLink(
            1,
            journalGenesis(journal),
            "consume-pending",
            reserved.reservationId,
            invocationId,
          );
          const result = await hub.consumeEffect({
            ...reserved,
            id: `consume-${stepNumber}`,
            invocationId,
            nowMs,
            journalTipSeq: link.seq,
            journalTipDigest: link.entryDigest,
            anchorExtension: [link],
          });
          if (result.ok) {
            receipt = result.value;
            pending = link;
          }
          decision = adapterDecision(result, "admitted");
          break;
        }
        case "effect.admitted": {
          const result = await hub.signAdmission(
            required(receipt),
            () => "signed",
          );
          if (result.ok) {
            issued += 1;
            delivered = true;
          }
          decision = result.ok
            ? "receipt-issued"
            : adapterDecision(
                {
                  ok: false,
                  code:
                    result.code === "duplicate-operation"
                      ? "no-reply-right"
                      : result.code,
                },
                "receipt-issued",
              );
          break;
        }
        case "network.lose-reply":
          delivered = false;
          decision = "ack";
          break;
        case "hub.crash":
          hub[Symbol.dispose]();
          decision = "ack";
          break;
        case "hub.recover":
          hub = await open(hub.fence);
          decision = "ack";
          break;
        case "host.record-handoff":
          handoff = delivered && !burned;
          delivered = false;
          decision = handoff ? "handoff-started" : "refused:receipt-unusable";
          break;
        case "host.launch":
          decision = handoff ? "launched" : "refused:no-continuation";
          handoff = false;
          break;
        case "host.burn-unused": {
          const originalLink = required(pending);
          burned = chainLink(
            originalLink.seq + 1,
            originalLink.entryDigest,
            "burned-unused",
            originalLink.reservationId,
            hex(required(event.invocation)),
          );
          decision = "burned-unused";
          break;
        }
        case "lease.expire": {
          nowMs = required(original).expiresAtMs + 1;
          const held = f.db
            .query(
              "SELECT 1 FROM exclusive_target WHERE reservation IS NOT NULL",
            )
            .get();
          expect(held).not.toBeNull();
          decision = "released";
          break;
        }
        case "effect.reconcile": {
          const link = required(pending);
          let proof: LocalBurnAttestation;
          if (event.evidence === "bare-absence-read") {
            proof = {
              kind: "bare-absence-read",
            } as unknown as LocalBurnAttestation;
          } else if (event.evidence === "local-burn-attestation") {
            const terminal = required(burned);
            const fields: Omit<LocalBurnAttestation, "signature"> = {
              ...journal,
              kind: "local-burn-attestation",
              reservationId: link.reservationId,
              invocationId: link.invocationId,
              baseAnchorSeq: link.seq,
              baseAnchorDigest: link.entryDigest,
              anchoredTipSeq: link.seq,
              anchoredTipDigest: link.entryDigest,
              journalSeq: terminal.seq,
              journalPrevDigest: link.entryDigest,
              checkpointKind: "os-monotonic-counter",
              checkpointSeq: terminal.seq,
              checkpointTipDigest: terminal.entryDigest,
              chainProof: [terminal],
              burnedAtMs: terminal.recordedAtMs,
            };
            proof = {
              ...fields,
              signature: sign(
                null,
                burnAttestationBytes(fields),
                key.privateKey,
              ).toString("base64url"),
            };
          } else
            throw new Error(
              `Unknown Lean settlement evidence ${event.evidence}`,
            );
          decision = adapterDecision(
            await hub.reconcileLocalBurn({
              ...required(reservation),
              nowMs,
              id: `settle-${stepNumber}`,
              invocationId: hex(required(event.invocation)),
              attempt: required(event.attempt),
              proof,
              publicKey: key.publicKey,
            }),
            "settled",
          );
          break;
        }
        default:
          throw new Error(`Unmapped Lean replay action ${event.op}`);
      }
      decisions.push(decision);
      effects.push(
        f.db
          .query<{ state: string; invocation: string | null }, []>(
            "SELECT status AS state, invocation FROM effect ORDER BY reservation",
          )
          .all(),
      );
      receipts.push(issued);
    }
  } finally {
    hub[Symbol.dispose]();
  }
  return { decisions, effects, receipts };
}

for (const control of vectors.negativeControls) {
  test(`Lean ${control.fault} exercises the corresponding storage refusal`, async () => {
    const { safe, disagreement } = cases[control.fault];
    const scenario = required(
      vectors.scenarios.find(({ name }) => name === safe),
    );
    expect(control.steps.map(({ event }) => event)).toEqual(
      scenario.steps.map(({ event }) => event),
    );
    const actual = await runAdmission(scenario);
    expect(actual.decisions).toEqual(
      scenario.steps.map(({ decision }) => decisionName(decision)),
    );
    expect(actual.decisions[disagreement]).not.toBe(
      decisionName(required(control.steps[disagreement]).decision),
    );
    expect(actual.effects).toEqual(
      scenario.steps.map(({ state }) =>
        state.reservations.map((effect) => ({
          state: effect.state,
          invocation:
            effect.invocation === null ? null : hex(effect.invocation),
        })),
      ),
    );
    expect(actual.receipts).toEqual(
      scenario.steps.map(({ state }) =>
        state.reservations.reduce(
          (count, reservation) => count + reservation.receiptsIssued,
          0,
        ),
      ),
    );
  });
}
