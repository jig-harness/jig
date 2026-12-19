// The world one storage replay runs in: a real SQLite file recovered through
// recoverHubStorage, a controlled clock, ed25519 burn proofs
// (burn-evidence.ts) and a controlled peer (host-peer.ts). It turns each event
// of the model into the storage call that answers it. Grants and offers a case
// takes for granted are set up before the step is measured, and a refused
// setup call stops the replay.

import type {
  AdmissionReceipt,
  KeyedWorkClaim,
  RecoveredHubStorage,
  SourcePosition,
} from "../../../packages/hub/src/storage/index.ts";
import { isRecord } from "../../../lib/record.ts";
import { canonicalDigest } from "../../../packages/hub/src/storage/burn.ts";
import {
  branch,
  grant,
  observation,
  trusted,
} from "../../design/hub-storage-fixture.ts";
import {
  type Fixture,
  initial,
  runner,
  target,
} from "../../design/hub-storage-recovery-fixture.ts";
import type { HubEvent, StateSummary } from "../hub-admission-types.ts";
import { BurnEvidence, consumePending } from "./burn-evidence.ts";
import { ReplayCaseError } from "./cases.ts";
import type { EffectsFacet } from "./compare.ts";
import { GrantLedger } from "./grant-ledger.ts";
import {
  type Claim,
  HostPeer,
  type PeerCounts,
  type Reserved,
} from "./host-peer.ts";
import { hex, hostIdOf } from "./identifiers.ts";
import { RecoveryLogCount } from "./recovery-log-count.ts";
import { StorageReader } from "./storage-reader.ts";

/** The storage module a world runs against; a mutated build can be passed. */
export interface StorageModule {
  recoverHubStorage: typeof import("../../../packages/hub/src/storage/index.ts").recoverHubStorage;
  burnAttestationBytes: typeof import("../../../packages/hub/src/storage/index.ts").burnAttestationBytes;
  trackerPartition: typeof import("../../../packages/hub/src/storage/index.ts").trackerPartition;
}

/** Storage numbers an attempt per work order; each claim opens a new work order. */
const ATTEMPT_NO = 1;
const CLOCK_START = 200;
const LEASE_MS = 700;
const OFFER_MS = 500;
const EVIDENCE_DEADLINE_MS = 890;

export type Result =
  | { ok: true; value?: unknown }
  | { ok: false; code: string };

/** What the peer and the recovery log had done when a step began. */
export interface StepStart {
  counts: PeerCounts;
  logEntries: number;
}

/** A setup call the model takes for granted: a refusal stops the replay. */
function setUp(call: string, result: Result) {
  if (!result.ok)
    throw new ReplayCaseError(`Setup: ${call} refused ${result.code}`);
}

export class StorageWorld {
  nowMs = CLOCK_START;
  /** The first error storage turned into a refusal code of its own. */
  private failure: unknown;
  hub!: RecoveredHubStorage;
  readonly claims = new Map<number, Claim>();
  readonly peer: HostPeer;
  readonly reader: StorageReader;
  readonly module: StorageModule;
  readonly fixture: Fixture;
  readonly grants = new GrantLedger();
  private readonly burns: BurnEvidence;
  private readonly log: RecoveryLogCount;
  private position!: SourcePosition;
  private readonly offered = new Set<string>();

  constructor(module: StorageModule, fixture: Fixture) {
    this.module = module;
    this.fixture = fixture;
    this.burns = new BurnEvidence(module.burnAttestationBytes);
    this.reader = new StorageReader(
      fixture.db,
      fixture.config.databasePath,
      () => this.nowMs,
      (host, stored) => this.grants.toModel(host, stored),
    );
    this.peer = new HostPeer((id) => this.reader.statusOf(id));
    this.log = new RecoveryLogCount(fixture);
  }

  /** Stop on an error inside storage: the refusal code it answers with would
      hide the error. */
  assertNoFailure() {
    if (this.failure === undefined) return;
    const { failure } = this;
    const message = failure instanceof Error ? failure.message : failure;
    throw new ReplayCaseError(`storage failed inside: ${String(message)}`, {
      cause: failure,
    });
  }

  // -- opening and crashing -------------------------------------------------

  async open(expectedFence: typeof initial) {
    const { anchor, config } = this.fixture;
    const result = await this.module.recoverHubStorage(config, {
      log: anchor,
      coordinator: anchor,
      expectedFence,
      reason: "reconcile",
      now: () => this.nowMs,
      onFailure: (error) => {
        this.failure ??= error;
      },
    });
    if (!result.ok)
      throw new ReplayCaseError(`recover refused: ${result.code}`, {
        cause: this.failure,
      });
    this.hub = result.value;
  }

  async start(state: StateSummary) {
    await this.open(initial);
    setUp(
      "recordSourceObservation",
      await this.hub.recordSourceObservation({
        ...trusted,
        kind: "tracker",
        observation,
      }),
    );
    const input = this.hub.nextSourceInvalidation(
      this.module.trackerPartition(observation.sourceInstanceId),
    );
    if (!input) throw new ReplayCaseError("Missing source invalidation");
    setUp(
      "applySourceInvalidation",
      await this.hub.applySourceInvalidation(input),
    );
    setUp(
      "confirmSourceInvalidation",
      await this.hub.confirmSourceInvalidation(input, 110),
    );
    this.position = input;
    for (const h of state.hosts) {
      await this.ensureHost(h.host, h.enabledRevision, h.issuedRevision);
    }
  }

  crash() {
    this.hub[Symbol.dispose]();
  }

  async recover() {
    await this.open(this.hub.fence);
  }

  close() {
    this.log.close();
    this.hub?.[Symbol.dispose]();
  }

  // -- setup before a step ---------------------------------------------------

  /** Grants and offers the model takes for granted. What they append to the
      recovery log belongs to no step. */
  async prepare(event: HubEvent) {
    if (event.host !== undefined) await this.ensureHost(event.host);
    if (event.op !== "work.claim") return;
    const { host, attempt, grantRevision } = event;
    if (host === undefined || attempt === undefined) return;
    await this.offer(
      host,
      attempt,
      this.grants.toStorage(host, grantRevision ?? 0),
    );
  }

  private async ensureHost(
    host: number,
    enabled: number | null = 1,
    issued = 1,
  ) {
    if (this.grants.knows(host)) return;
    setUp("grant", await this.recordGrant(host, issued, enabled !== null));
    this.grants.opened(host, issued, enabled !== null);
  }

  /** Offer an attempt's work to a host. Storage makes no offer under a grant
      that is not enabled, so a claim that presents one is sent without an
      offer: the claim is refused on its grant before its offer is read. */
  private async offer(host: number, attempt: number, grantRevision: number) {
    const workId = `work-${attempt}`;
    if (this.offered.has(workId)) return;
    if (this.grants.enabled(host) !== grantRevision) return;
    setUp(
      "recordWorkOffer",
      await this.hub.recordWorkOffer({
        ...runner,
        hostId: hostIdOf(host),
        grantRevision,
        workId,
        offerId: workId,
        target: "target",
        evidenceRevision: 1,
        evaluation: 1,
        remaining: 1,
        expiresAtMs: this.nowMs + OFFER_MS,
        targets: [branch],
        inputs: [this.position],
      }),
    );
    this.offered.add(workId);
  }

  beginStep(): StepStart {
    return {
      counts: { ...this.peer.counts },
      logEntries: this.log.entries(),
    };
  }

  // -- grants ----------------------------------------------------------------

  private async recordGrant(
    host: number,
    revision: number,
    enabled: boolean,
  ): Promise<Result> {
    const subject = hostIdOf(host);
    const recorded = await this.hub.recordDirectoryGrant({
      ...grant,
      subject,
      revision,
      enabled,
    });
    if (!recorded.ok) return recorded;
    return this.hub.applyDirectoryGrant({
      subject,
      revision,
      destination: "work",
    });
  }

  async issueGrant(host: number) {
    const stored = this.grants.next(host);
    const result = await this.recordGrant(host, stored, true);
    if (result.ok) this.grants.issued(host, stored);
    return result;
  }

  async revokeGrant(host: number) {
    const stored = this.grants.next(host);
    const result = await this.recordGrant(host, stored, false);
    if (result.ok) this.grants.revoked(host, stored);
    return result;
  }

  // -- work -----------------------------------------------------------------

  async claim(
    index: number,
    host: number,
    attempt: number,
    modelRevision: number,
  ) {
    const workId = `work-${attempt}`;
    const revision = this.grants.toStorage(host, modelRevision);
    const hostId = hostIdOf(host);
    const leaseId = `lease-${workId}`;
    const request: KeyedWorkClaim = {
      ...runner,
      nowMs: this.nowMs,
      hostId,
      grantRevision: revision,
      workId,
      offerId: workId,
      authorityGeneration: 1,
      expectedEvidenceRevision: 1,
      evaluationGeneration: 1,
      id: `claim-${index}`,
      leaseId,
      expiresAtMs: this.nowMs + LEASE_MS,
    };
    const result = await this.hub.claimWork(request);
    if (result.ok)
      this.claims.set(attempt, {
        host,
        attempt,
        workId,
        leaseId,
        grantRevision: revision,
      });
    return result;
  }

  /** Whether storage's reply names the claim that was asked for. */
  claimNamed(attempt: number, reply: unknown): boolean {
    const claim = this.claims.get(attempt);
    return (
      isRecord(reply) &&
      reply.workId === claim?.workId &&
      reply.leaseId === claim?.leaseId &&
      reply.attempt === ATTEMPT_NO
    );
  }

  private claimFor(
    host: number,
    attempt: number,
    modelRevision: number,
  ): Claim {
    const known = this.claims.get(attempt);
    if (known && known.host === host)
      return {
        ...known,
        grantRevision: this.grants.toStorage(host, modelRevision),
      };
    const workId = `work-${attempt}`;
    return {
      host,
      attempt,
      workId,
      leaseId: `lease-${workId}`,
      grantRevision: this.grants.toStorage(host, modelRevision),
    };
  }

  private base(claim: Claim) {
    return {
      ...runner,
      hostId: hostIdOf(claim.host),
      grantRevision: claim.grantRevision,
      nowMs: this.nowMs,
      workId: claim.workId,
      attempt: ATTEMPT_NO,
      leaseId: claim.leaseId,
      authorityGeneration: 1,
      expectedEvidenceRevision: 1,
    };
  }

  async reserve(
    index: number,
    next: number,
    host: number,
    attempt: number,
    modelRevision: number,
    effectKind: "launch" | "external-write",
  ) {
    const claim = this.claimFor(host, attempt, modelRevision);
    const reservationId = hex(next);
    const shape =
      effectKind === "launch"
        ? { effectKind: "launch" as const, target }
        : {
            effectKind: "tracker.write" as const,
            target: {
              sourceInstanceId: observation.sourceInstanceId,
              itemId: observation.itemId,
              action: "comment" as const,
              bodyDigest: `sha256:${"0".repeat(64)}`,
              bindingAuthorityGeneration: 1,
            },
          };
    const spec = {
      workId: claim.workId,
      attempt: ATTEMPT_NO,
      ...shape,
    };
    const result = await this.hub.reserveEffect({
      ...this.base(claim),
      ...spec,
      reservationId,
      id: `reserve-${index}`,
      idempotencyKey: `reserve-${index}`,
      effectDigest: canonicalDigest(spec),
      exclusiveTargets: [branch],
      evidenceDeadlineAtMs: EVIDENCE_DEADLINE_MS,
    });
    if (result.ok)
      this.peer.reservations.set(next, {
        ...claim,
        id: next,
        effectKind,
        journal: "undecided",
        delivered: false,
        ready: false,
        dead: false,
      });
    return result;
  }

  private reservedOrStray(id: number, host: number): Reserved {
    const known = this.peer.reservations.get(id);
    if (known) return known;
    const claim = this.claimFor(host, id + 1, 1);
    return {
      ...claim,
      id,
      effectKind: "launch",
      journal: "undecided",
      delivered: false,
      ready: false,
      dead: false,
    };
  }

  /** The reservation the event names, or a stray one for a reservation no
      reserve created, held by the host of the latest claim. */
  reservationOf(id: number): Reserved {
    const latest = [...this.claims.values()].at(-1);
    return this.reservedOrStray(id, latest?.host ?? 1);
  }

  async consume(index: number, id: number, invocation: number) {
    const res = this.reservationOf(id);
    const link = consumePending(res.host, id, invocation);
    const result = await this.hub.consumeEffect({
      ...this.base(res),
      id: `consume-${index}`,
      reservationId: hex(id),
      invocationId: hex(invocation),
      journalTipSeq: link.seq,
      journalTipDigest: link.entryDigest,
      anchorExtension: [link],
    });
    if (result.ok) {
      res.receipt = result.value as AdmissionReceipt;
      res.pending = link;
      res.invocation = invocation;
    }
    return result;
  }

  /** Sign the receipt the consume issued; nothing to sign when none was. */
  async signReceipt(id: number) {
    const res = this.peer.reservations.get(id);
    if (!res?.receipt) return undefined;
    const result = await this.hub.signAdmission(res.receipt, () => {
      this.peer.counts.receipts += 1;
      return "signed";
    });
    if (result.ok) res.delivered = true;
    return result;
  }

  // -- settlement -----------------------------------------------------------

  /** What a settlement names. The host presents the grant it holds now, or the
      one it reserved under when it holds none. An attempt other than the
      reservation's own is sent as another attempt of the same work order. */
  private settlement(
    index: number,
    res: Reserved,
    invocation: number,
    attempt: number,
  ) {
    const grantRevision = this.grants.enabled(res.host) ?? res.grantRevision;
    return {
      ...this.base({ ...res, grantRevision }),
      attempt: attempt === res.attempt ? ATTEMPT_NO : ATTEMPT_NO + 1,
      id: `settle-${index}`,
      reservationId: hex(res.id),
      invocationId: hex(invocation),
    };
  }

  async reconcile(
    index: number,
    id: number,
    invocation: number,
    attempt: number,
    evidence: string,
  ) {
    const res = this.reservationOf(id);
    return this.hub.reconcileLocalBurn({
      ...this.settlement(index, res, invocation, attempt),
      proof: this.burns.proofFor(res, invocation, evidence),
      publicKey: this.burns.publicKey,
    });
  }

  async escalate(index: number, id: number, invocation: number) {
    const res = this.reservationOf(id);
    return this.hub.escalateEffect(
      this.settlement(index, res, invocation, res.attempt),
    );
  }

  effectsSince({ counts, logEntries }: StepStart): EffectsFacet {
    const { receipts, handoffs, launches } = this.peer.counts;
    return {
      logAppended: this.log.entries() > logEntries,
      receipts: receipts - counts.receipts,
      handoffs: handoffs - counts.handoffs,
      launches: launches - counts.launches,
    };
  }
}
