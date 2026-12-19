// The world one storage replay runs in: a real SQLite file recovered through
// recoverHubStorage, a controlled clock, ed25519 burn proofs and a controlled
// peer (host-peer.ts). It turns each event of the model into the storage call
// that answers it.

import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import type { LocalBurnAttestation } from "../../../packages/protocol/src/contract/entry.ts";
import type {
  AdmissionReceipt,
  KeyedWorkClaim,
  RecoveredHubStorage,
  SourcePosition,
} from "../../../packages/hub/src/storage/index.ts";
import {
  canonicalDigest,
  journalGenesis,
} from "../../../packages/hub/src/storage/burn.ts";
import {
  branch,
  grant,
  observation,
  trusted,
} from "../../design/hub-storage-fixture.ts";
import {
  chainLink,
  type Fixture,
  initial,
  runner,
  target,
} from "../../design/hub-storage-recovery-fixture.ts";
import type { StateSummary } from "../hub-admission-types.ts";
import type { EffectsFacet } from "./compare.ts";
import {
  type Claim,
  HostPeer,
  type Link,
  type PeerCounts,
  type Reserved,
} from "./host-peer.ts";
import { hex, hostIdOf } from "./identifiers.ts";
import { StorageReader } from "./storage-reader.ts";

/** The storage module a world runs against; a mutated build can be passed. */
export interface StorageModule {
  recoverHubStorage: typeof import("../../../packages/hub/src/storage/index.ts").recoverHubStorage;
  burnAttestationBytes: typeof import("../../../packages/hub/src/storage/index.ts").burnAttestationBytes;
  trackerPartition: typeof import("../../../packages/hub/src/storage/index.ts").trackerPartition;
}

const BOOT = runner.boot;
/** Storage numbers an attempt per work order; each claim opens a new work order. */
const ATTEMPT_NO = 1;
const CLOCK_START = 200;
const LEASE_MS = 700;
const OFFER_MS = 500;
const EVIDENCE_DEADLINE_MS = 890;

export type Result =
  | { ok: true; value?: unknown }
  | { ok: false; code: string };

interface Grants {
  counter: number;
  issued: number;
  toStorage: Map<number, number>;
  toModel: Map<number, number>;
}

export class StorageWorld {
  nowMs = CLOCK_START;
  hub!: RecoveredHubStorage;
  readonly claims = new Map<number, Claim>();
  readonly peer: HostPeer;
  readonly reader: StorageReader;
  readonly module: StorageModule;
  readonly fixture: Fixture;
  private readonly grants = new Map<number, Grants>();
  private readonly key = generateKeyPairSync("ed25519");
  private position!: SourcePosition;
  private offered = new Set<string>();
  private headMoved = false;

  constructor(module: StorageModule, fixture: Fixture) {
    this.module = module;
    this.fixture = fixture;
    this.reader = new StorageReader(
      fixture.db,
      fixture.config.databasePath,
      () => this.nowMs,
      (host, stored) => this.grants.get(host)?.toModel.get(stored) ?? null,
    );
    this.peer = new HostPeer((id) => this.reader.statusOf(id));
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
    });
    if (!result.ok) throw new Error(`recover refused: ${result.code}`);
    this.hub = result.value;
  }

  async start(state: StateSummary) {
    await this.open(initial);
    await this.hub.recordSourceObservation({
      ...trusted,
      kind: "tracker",
      observation,
    });
    const input = this.hub.nextSourceInvalidation(
      this.module.trackerPartition(observation.sourceInstanceId),
    );
    if (!input) throw new Error("Missing source invalidation");
    await this.hub.applySourceInvalidation(input);
    await this.hub.confirmSourceInvalidation(input, 110);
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
    this.hub[Symbol.dispose]();
  }

  // -- grants ----------------------------------------------------------------

  async ensureHost(host: number, enabled: number | null = 1, issued = 1) {
    if (this.grants.has(host)) return;
    const record: Grants = {
      counter: issued,
      issued,
      toStorage: new Map([[issued, issued]]),
      toModel: new Map([[issued, issued]]),
    };
    this.grants.set(host, record);
    await this.recordGrant(host, issued, enabled !== null);
  }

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
    const applied = await this.hub.applyDirectoryGrant({
      subject,
      revision,
      destination: "work",
    });
    return recorded.ok ? applied : recorded;
  }

  /** The storage revision a model revision stands for; an unissued one maps to
      a number no grant carries. */
  storageRevision(host: number, modelRevision: number) {
    const mapped = this.grants.get(host)?.toStorage.get(modelRevision);
    return mapped ?? 1000 + modelRevision;
  }

  async issueGrant(host: number) {
    await this.ensureHost(host);
    const g = this.grants.get(host) as Grants;
    g.counter += 1;
    g.issued += 1;
    g.toStorage.set(g.issued, g.counter);
    g.toModel.set(g.counter, g.issued);
    return this.measured(() => this.recordGrant(host, g.counter, true));
  }

  async revokeGrant(host: number) {
    await this.ensureHost(host);
    const g = this.grants.get(host) as Grants;
    g.counter += 1;
    return this.measured(() => this.recordGrant(host, g.counter, false));
  }

  // -- the head of the recovery log ----------------------------------------

  private head() {
    const row = this.fixture.db
      .query<{ n: number }, []>(
        "SELECT coalesce(sum(applied_seq),0) AS n FROM partition_head",
      )
      .get();
    return Number(row?.n ?? 0);
  }

  beginStep() {
    this.headMoved = false;
  }

  async measured(call: () => Promise<Result>): Promise<Result> {
    const before = this.head();
    const result = await call();
    if (this.head() !== before) this.headMoved = true;
    return result;
  }

  // -- work -----------------------------------------------------------------

  async claim(
    index: number,
    host: number,
    attempt: number,
    modelRevision: number,
  ) {
    await this.ensureHost(host);
    const workId = `work-${attempt}`;
    const revision = this.storageRevision(host, modelRevision);
    const hostId = hostIdOf(host);
    if (!this.offered.has(workId)) {
      this.offered.add(workId);
      await this.hub.recordWorkOffer({
        ...runner,
        hostId,
        grantRevision: revision,
        workId,
        offerId: workId,
        target: "target",
        evidenceRevision: 1,
        evaluation: 1,
        remaining: 1,
        expiresAtMs: this.nowMs + OFFER_MS,
        targets: [branch],
        inputs: [this.position],
      });
    }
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
    const result = await this.measured(() => this.hub.claimWork(request));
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

  private claimFor(
    host: number,
    attempt: number,
    modelRevision: number,
  ): Claim {
    const known = this.claims.get(attempt);
    if (known && known.host === host)
      return {
        ...known,
        grantRevision: this.storageRevision(host, modelRevision),
      };
    const workId = `work-${attempt}`;
    return {
      host,
      attempt,
      workId,
      leaseId: `lease-${workId}`,
      grantRevision: this.storageRevision(host, modelRevision),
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
    await this.ensureHost(host);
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
    const result = await this.measured(() =>
      this.hub.reserveEffect({
        ...this.base(claim),
        ...spec,
        reservationId,
        id: `reserve-${index}`,
        idempotencyKey: `reserve-${index}`,
        effectDigest: canonicalDigest(spec),
        exclusiveTargets: [branch],
        evidenceDeadlineAtMs: EVIDENCE_DEADLINE_MS,
      }),
    );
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
    const reservationId = hex(id);
    const invocationId = hex(invocation);
    const journal = {
      instanceId: initial.instanceId,
      hostId: hostIdOf(res.host),
      incarnation: BOOT,
    };
    const link = chainLink(
      1,
      journalGenesis(journal),
      "consume-pending",
      reservationId,
      invocationId,
    );
    const result = await this.measured(() =>
      this.hub.consumeEffect({
        ...this.base(res),
        id: `consume-${index}`,
        reservationId,
        invocationId,
        journalTipSeq: link.seq,
        journalTipDigest: link.entryDigest,
        anchorExtension: [link],
      }),
    );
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

  private attestation(res: Reserved, link: Link): LocalBurnAttestation {
    const terminal = res.burned;
    const fields: Omit<LocalBurnAttestation, "signature"> = {
      instanceId: initial.instanceId,
      hostId: hostIdOf(res.host),
      incarnation: BOOT,
      kind: "local-burn-attestation",
      reservationId: link.reservationId,
      invocationId: link.invocationId,
      baseAnchorSeq: link.seq,
      baseAnchorDigest: link.entryDigest,
      anchoredTipSeq: link.seq,
      anchoredTipDigest: link.entryDigest,
      journalSeq: terminal?.seq ?? link.seq,
      journalPrevDigest: link.entryDigest,
      checkpointKind: "os-monotonic-counter",
      checkpointSeq: terminal?.seq ?? link.seq,
      checkpointTipDigest: terminal?.entryDigest ?? link.entryDigest,
      chainProof: terminal ? [terminal] : [],
      burnedAtMs: terminal?.recordedAtMs ?? link.recordedAtMs,
    };
    const signature = sign(
      null,
      this.module.burnAttestationBytes(fields),
      this.key.privateKey,
    ).toString("base64url");
    return { ...fields, signature };
  }

  private proofFor(res: Reserved, link: Link, evidence: string) {
    if (evidence === "bare-absence-read")
      return { kind: "bare-absence-read" } as unknown as LocalBurnAttestation;
    return this.attestation(res, link);
  }

  private settlement(res: Reserved, invocation: number, index: number) {
    const link =
      res.pending ??
      chainLink(
        1,
        journalGenesis({
          instanceId: initial.instanceId,
          hostId: hostIdOf(res.host),
          incarnation: BOOT,
        }),
        "consume-pending",
        hex(res.id),
        hex(invocation),
      );
    return {
      ...this.base(res),
      id: `settle-${index}`,
      reservationId: hex(res.id),
      invocationId: hex(invocation),
      link,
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
    const { link, ...request } = this.settlement(res, invocation, index);
    const publicKey: KeyObject = this.key.publicKey;
    void attempt;
    return this.measured(() =>
      this.hub.reconcileLocalBurn({
        ...request,
        proof: this.proofFor(res, link, evidence),
        publicKey,
      }),
    );
  }

  async escalate(index: number, id: number, invocation: number) {
    const res = this.reservationOf(id);
    const { link: _link, ...request } = this.settlement(res, invocation, index);
    return this.measured(() => this.hub.escalateEffect(request));
  }

  effectsSince(before: PeerCounts): EffectsFacet {
    const { receipts, handoffs, launches } = this.peer.counts;
    return {
      logAppended: this.headMoved,
      receipts: receipts - before.receipts,
      handoffs: handoffs - before.handoffs,
      launches: launches - before.launches,
    };
  }
}
