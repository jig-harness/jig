// The world one storage replay runs in: a real SQLite file recovered through
// recoverHubStorage, a controlled clock, ed25519 burn proofs
// (burn-evidence.ts) and a controlled peer (host-peer.ts). It turns each event
// of the model into the storage call that answers it. Grants and offers a case
// takes for granted are set up before the step is measured, and a refused
// setup call stops the replay.

import { Database } from "bun:sqlite";
import { join } from "node:path";
import type {
  AdmissionReceipt,
  KeyedWorkClaim,
  RecoveredHubStorage,
  SourcePosition,
} from "../../../packages/hub/src/storage/index.ts";
import { isRecord } from "../../../lib/record.ts";
import { canonicalDigest } from "../../../packages/protocol/src/effect-journal.ts";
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
  type Link,
  type PeerCounts,
  type Reserved,
} from "./host-peer.ts";
import { ATTEMPT_NO, hex, hostIdOf, workIdOf } from "./identifiers.ts";
import { RecoveryLogCount } from "./recovery-log-count.ts";
import { StorageReader } from "./storage-reader.ts";

/** The storage module a world runs against; a mutated build can be passed. */
export interface StorageModule {
  recoverHubStorage: typeof import("../../../packages/hub/src/storage/index.ts").recoverHubStorage;
  burnAttestationBytes: typeof import("../../../packages/hub/src/storage/index.ts").burnAttestationBytes;
  trackerPartition: typeof import("../../../packages/hub/src/storage/index.ts").trackerPartition;
}

const CLOCK_START = 200;
const LEASE_MS = 700;
const OFFER_MS = 500;
const EVIDENCE_MS = 690;
/** Grants outlive every quarantine a case waits for. */
const GRANT_ENDS_MS = 10_000_000;
/** The shortest quarantine after a restore, from the protocol
    (design/hub-protocol/ordering-and-recovery.md). */
const QUARANTINE_MS = 360_000;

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
  reader: StorageReader;
  readonly module: StorageModule;
  readonly fixture: Fixture;
  readonly grants = new GrantLedger();
  private readonly burns: BurnEvidence;
  private readonly log: RecoveryLogCount;
  private position!: SourcePosition;
  private readonly offered = new Set<string>();
  /** Every granted claim, at the number the model gives its lease. */
  private readonly granted: Claim[] = [];
  /** How often the model has used an attempt number. */
  private readonly uses = new Map<number, number>();
  /** The newest entry of each host's journal that the Hub has accepted. */
  private readonly tips = new Map<number, Link>();
  /** The stored Hub now in use: the original file, or the restored copy. */
  private config: Fixture["config"];
  private restoredDb: Database | undefined;
  private readonly backupPath: string;
  private authorityGeneration = 1;
  private restoredAtMs: number | undefined;
  private crashed = false;
  private opened = 0;

  constructor(module: StorageModule, fixture: Fixture) {
    this.module = module;
    this.fixture = fixture;
    this.burns = new BurnEvidence(module.burnAttestationBytes);
    this.config = fixture.config;
    this.backupPath = join(fixture.dir, "backup.sqlite");
    this.reader = this.readerOf(fixture.db, fixture.config.databasePath);
    this.peer = new HostPeer((id) => this.reader.statusOf(id));
    this.log = new RecoveryLogCount(fixture);
  }

  private readerOf(db: Database, databasePath: string) {
    return new StorageReader(
      db,
      databasePath,
      () => this.nowMs,
      (host, stored) => this.grants.toModel(host, stored),
    );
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

  async open(
    expectedFence: typeof initial,
    reason: "reconcile" | "restore" = "reconcile",
  ) {
    const { anchor } = this.fixture;
    this.opened += 1;
    const opening = this.opened;
    const result = await this.module.recoverHubStorage(this.config, {
      log: anchor,
      coordinator: anchor,
      expectedFence,
      reason,
      now: () => this.nowMs,
      onFailure: (error) => {
        // A Hub that a restore has replaced reports that it lost its fence.
        if (opening === this.opened) this.failure ??= error;
      },
    });
    if (!result.ok)
      throw new ReplayCaseError(`recover refused: ${result.code}`, {
        cause: this.failure,
      });
    this.hub = result.value;
    this.crashed = false;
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

  /** Copy the database as it stands before the first step of a case. */
  backup() {
    this.fixture.db.query("VACUUM INTO ?").run(this.backupPath);
  }

  /** Restore the copy made before the case, over the log the case has filled,
      while the original Hub still runs. Returns what the restore left as it
      was, or nothing when it moved all a restore must. */
  async restore(): Promise<string | undefined> {
    const replaced = this.hub;
    const before = this.reader.standing();
    this.config = { ...this.config, databasePath: this.backupPath };
    try {
      await this.open(replaced.fence, "restore");
      this.restoredDb = new Database(this.backupPath);
      this.reader = this.readerOf(this.restoredDb, this.backupPath);
      this.authorityGeneration += 1;
      this.restoredAtMs = this.nowMs;
      const after = this.reader.standing();
      if (after.fence !== before.fence + 1) return "the coordinator fence";
      if (after.epoch !== before.epoch + 1) return "the recovery epoch";
      if (after.generation !== this.authorityGeneration)
        return "the authority generation";
      return (await replaced.ready()) ? "the replaced coordinator" : undefined;
    } finally {
      replaced[Symbol.dispose]();
    }
  }

  /** Whether storage holds admissions now. A crashed Hub answers nothing, so
      only its stored deadline is read. */
  quarantined(): boolean {
    return this.crashed
      ? this.reader.standing().until > this.nowMs
      : this.hub.quarantine().active;
  }

  /** Ask storage whether admissions are open again: while a reservation can
      still be consumed, or else when the six minutes have passed. */
  reopened(unconsumed: boolean): "open" | "held" | "open too early" {
    const ends = (this.restoredAtMs ?? this.nowMs) + QUARANTINE_MS;
    const lapses = unconsumed ? this.reader.reservationExpiry() : undefined;
    if (lapses !== undefined) this.waitUntil(lapses - 1);
    else {
      this.waitUntil(ends - 1);
      if (this.nowMs < ends && !this.quarantined()) return "open too early";
      this.waitUntil(ends);
    }
    return this.quarantined() ? "held" : "open";
  }

  private waitUntil(ms: number) {
    this.nowMs = Math.max(this.nowMs, ms);
  }

  crash() {
    this.hub[Symbol.dispose]();
    this.crashed = true;
  }

  async recover() {
    await this.open(this.hub.fence);
  }

  close() {
    this.log.close();
    this.restoredDb?.close();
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
    const workId = this.workIdFor(attempt);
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

  /** The work order that stands for the model's current use of a number. */
  private workIdFor(attempt: number) {
    return workIdOf(attempt, this.uses.get(attempt));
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
      expiresAtMs: GRANT_ENDS_MS,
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
    const workId = this.workIdFor(attempt);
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
      authorityGeneration: this.authorityGeneration,
      expectedEvidenceRevision: 1,
      evaluationGeneration: 1,
      id: `claim-${index}`,
      leaseId,
      expiresAtMs: this.nowMs + LEASE_MS,
    };
    const result = await this.hub.claimWork(request);
    if (result.ok) {
      const claim = { host, attempt, workId, leaseId, grantRevision: revision };
      this.claims.set(attempt, claim);
      this.granted.push(claim);
    }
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
    const workId = this.workIdFor(attempt);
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
      authorityGeneration: this.authorityGeneration,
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
        ? {
            effectKind: "launch" as const,
            target: {
              ...target,
              bindingAuthorityGeneration: this.authorityGeneration,
            },
          }
        : {
            effectKind: "tracker.write" as const,
            target: {
              sourceInstanceId: observation.sourceInstanceId,
              itemId: observation.itemId,
              action: "comment" as const,
              bodyDigest: `sha256:${"0".repeat(64)}`,
              bindingAuthorityGeneration: this.authorityGeneration,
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
      evidenceDeadlineAtMs: this.nowMs + EVIDENCE_MS,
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

  /** Give back the lease the model names by its number. */
  async release(index: number, lease: number, host: number) {
    const claim = this.granted[lease] ?? this.claimFor(host, 0, 1);
    const { workId, leaseId } = claim;
    const result = await this.hub.releaseLease({
      hostId: hostIdOf(host),
      authorityGeneration: this.authorityGeneration,
      nowMs: this.nowMs,
      id: `release-${index}`,
      workId,
      leaseId,
      attempt: ATTEMPT_NO,
      reason: "released",
    });
    if (result.ok)
      this.uses.set(claim.attempt, (this.uses.get(claim.attempt) ?? 1) + 1);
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
    const link = consumePending(
      res.host,
      id,
      invocation,
      this.tips.get(res.host),
    );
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
      this.tips.set(res.host, link);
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
    const result = await this.hub.reconcileLocalBurn({
      ...this.settlement(index, res, invocation, attempt),
      proof: this.burns.proofFor(res, invocation, evidence),
      publicKey: this.burns.publicKey,
    });
    if (result.ok && res.burned) this.tips.set(res.host, res.burned);
    return result;
  }

  async abandon(index: number, id: number) {
    const res = this.reservationOf(id);
    const { invocationId: _none, ...abandoned } = this.settlement(
      index,
      res,
      0,
      res.attempt,
    );
    return this.hub.abandonEffect(abandoned);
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
      logAppends: this.log.entries() - logEntries,
      receipts: receipts - counts.receipts,
      handoffs: handoffs - counts.handoffs,
      launches: launches - counts.launches,
    };
  }
}
