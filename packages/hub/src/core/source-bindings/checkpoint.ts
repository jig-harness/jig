// Scope: canonical registry checkpoints (`checkpoint.json`): strict parsing
// and serialization, domain-separated Ed25519 authority verification bound to
// one registry and branch, and continuity verification from one checkpoint to
// the next.
import { modeTransitionProblem, sameDrainedRemoval } from "./history.ts";
import {
  canonicalModeRecord,
  canonicalOrgDefault,
  fieldsProblem,
  isCount,
  isDigest,
  type ModeRecord,
  modeRecordObjectProblem,
  type OrgDefault,
  objectFields,
  orgDefaultObjectProblem,
  type Parsed,
  sameTrackerBinding,
  serializeModeRecord,
  serializeOrgDefault,
} from "./mode-record.ts";
import { isOid } from "./reader.ts";
import { refuse } from "./refusals.ts";
import type { RegistryLocation } from "./registry-location.ts";
import {
  type CheckpointPublicKey,
  type CheckpointSigner,
  isEd25519SignatureText,
  verifyEd25519Signature,
} from "./signing.ts";
import { branchProblem, idProblem, ORG_DEFAULT_PATH } from "./subjects.ts";

const CHECKPOINT_DOMAIN = "jig-source-binding-checkpoint-v1";
const TRACKER_HASH = /^[0-9a-f]{64}$/;

/** The registry identity a checkpoint is bound to, preventing cross-registry replay. */
export interface CheckpointRegistry {
  forgeId: string;
  ownerId: string;
  repository: string;
  branch: string;
}

/** Hash-chain link to the immediately preceding checkpoint. */
export interface PriorCheckpointLink {
  sequence: number;
  commitOid: string;
  atCommit: string;
  /** SHA-256 of the prior checkpoint's exact `checkpoint.json` bytes. */
  digest: string;
}

/** The active `org-default.json` at `atCommit`. */
export interface CheckpointDeclaration {
  digest: string;
  record: OrgDefault;
}

/** One subject's verified state at `atCommit`. */
export interface CheckpointSubjectEntry {
  digest: string;
  record: ModeRecord;
  /** Whether the subject was ever `mode: "managed"` at or before `atCommit`. */
  everManaged: boolean;
}

/** The signed checkpoint payload (everything except `authority`). */
export interface CheckpointPayload {
  schemaVersion: 1;
  sequence: number;
  registry: CheckpointRegistry;
  rootCommit: string;
  atCommit: string;
  commitHeight: number;
  createdAtMs: number;
  priorCheckpoint: PriorCheckpointLink | null;
  declaration: CheckpointDeclaration | null;
  subjects: Record<string, CheckpointSubjectEntry>;
}

/** Authority attribution and signature over the canonical payload. */
export interface CheckpointAuthority {
  keyId: string;
  algorithm: "ed25519";
  signature: string;
}

/** The complete signed checkpoint, before splitting it into files for storage. */
export interface Checkpoint extends CheckpointPayload {
  authority: CheckpointAuthority;
}

/** Summary returned when a checkpoint is written and verified on readback. */
export interface VerifiedCheckpoint {
  sequence: number;
  commitOid: string;
  atCommit: string;
  rootCommit: string;
  commitHeight: number;
  createdAtMs: number;
  subjectCount: number;
  hasDeclaration: boolean;
  keyId: string;
  digest: string;
}

/** Input to `service.checkpoint`. */
export interface CheckpointInput {
  signer: CheckpointSigner;
  /** Optional deadline override for checkpointing a long uncheckpointed segment. */
  deadlineMs?: number;
}

const isPositiveInt = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1;

/** Deterministic UTF-16 code-unit sort, matching `MemoryGitRefStore`. */
export function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Whether `path` is a valid subject record path (`repos/<id>.json` or `trackers/<hash>.json`). */
export function isSubjectPath(path: string): boolean {
  if (path.startsWith("repos/") && path.endsWith(".json")) {
    const repoId = path.slice("repos/".length, -".json".length);
    return idProblem(repoId) === null;
  }
  if (path.startsWith("trackers/") && path.endsWith(".json")) {
    const hash = path.slice("trackers/".length, -".json".length);
    return TRACKER_HASH.test(hash);
  }
  return false;
}

function canonicalSubjects(
  subjects: Readonly<Record<string, CheckpointSubjectEntry>>,
): Record<string, CheckpointSubjectEntry> {
  const ordered: Record<string, CheckpointSubjectEntry> = {};
  for (const path of Object.keys(subjects).sort(byCodeUnit)) {
    const entry = subjects[path] as CheckpointSubjectEntry;
    ordered[path] = {
      digest: entry.digest,
      record: canonicalModeRecord(entry.record),
      everManaged: entry.everManaged,
    };
  }
  return ordered;
}

function canonicalPayload(payload: CheckpointPayload): CheckpointPayload {
  const prior = payload.priorCheckpoint;
  const decl = payload.declaration;
  return {
    schemaVersion: payload.schemaVersion,
    sequence: payload.sequence,
    registry: {
      forgeId: payload.registry.forgeId,
      ownerId: payload.registry.ownerId,
      repository: payload.registry.repository,
      branch: payload.registry.branch,
    },
    rootCommit: payload.rootCommit,
    atCommit: payload.atCommit,
    commitHeight: payload.commitHeight,
    createdAtMs: payload.createdAtMs,
    priorCheckpoint:
      prior === null
        ? null
        : {
            sequence: prior.sequence,
            commitOid: prior.commitOid,
            atCommit: prior.atCommit,
            digest: prior.digest,
          },
    declaration:
      decl === null
        ? null
        : {
            digest: decl.digest,
            record: canonicalOrgDefault(decl.record),
          },
    subjects: canonicalSubjects(payload.subjects),
  };
}

/** Canonical single-line JSON of the payload covered by the authority signature. */
function serializeCheckpointPayload(payload: CheckpointPayload): string {
  return JSON.stringify(canonicalPayload(payload));
}

/** Domain-separated canonical UTF-8 bytes signed by the checkpoint authority. */
export function checkpointSigningBytes(
  payload: CheckpointPayload,
  keyId: string,
  algorithm: "ed25519",
): Uint8Array {
  return new TextEncoder().encode(
    `${CHECKPOINT_DOMAIN}\n${keyId}\n${algorithm}\n${serializeCheckpointPayload(payload)}`,
  );
}

/** Canonical single-line JSON of `checkpoint` with a trailing newline. */
export function serializeCheckpoint(checkpoint: Checkpoint): string {
  return `${JSON.stringify({
    ...canonicalPayload(checkpoint),
    authority: {
      keyId: checkpoint.authority.keyId,
      algorithm: checkpoint.authority.algorithm,
      signature: checkpoint.authority.signature,
    },
  })}\n`;
}

const REGISTRY_CHECKS = {
  forgeId: (v: unknown) => idProblem(v) === null,
  ownerId: (v: unknown) => idProblem(v) === null,
  repository: (v: unknown) => idProblem(v) === null,
  branch: (v: unknown) => branchProblem(v) === null,
};

const PRIOR_CHECKS = {
  sequence: isPositiveInt,
  commitOid: isOid,
  atCommit: isOid,
  digest: isDigest,
};

const AUTHORITY_CHECKS = {
  keyId: (v: unknown) => idProblem(v) === null,
  algorithm: (v: unknown) => v === "ed25519",
  signature: isEd25519SignatureText,
};

const TOP_LEVEL_CHECKS = {
  schemaVersion: (v: unknown) => v === 1,
  sequence: isPositiveInt,
  registry: (v: unknown) => {
    const f = objectFields(v);
    return f !== null && fieldsProblem(f, REGISTRY_CHECKS) === null;
  },
  rootCommit: isOid,
  atCommit: isOid,
  commitHeight: isPositiveInt,
  createdAtMs: isCount,
  priorCheckpoint: (v: unknown) => {
    if (v === null) return true;
    const f = objectFields(v);
    return f !== null && fieldsProblem(f, PRIOR_CHECKS) === null;
  },
  declaration: (v: unknown) => {
    if (v === null) return true;
    const f = objectFields(v);
    return (
      f !== null &&
      fieldsProblem(f, {
        digest: isDigest,
        record: (r) => orgDefaultObjectProblem(r) === null,
      }) === null
    );
  },
  subjects: (v: unknown) => objectFields(v) !== null,
  authority: (v: unknown) => {
    const f = objectFields(v);
    return f !== null && fieldsProblem(f, AUTHORITY_CHECKS) === null;
  },
};

function subjectDrainRulesProblem(
  path: string,
  record: ModeRecord,
  everManaged: boolean,
): string | null {
  const drained = record.drainedRemoval;
  if (!everManaged && (record.mode === "managed" || drained !== undefined))
    return `subject ${path} requires everManaged to be true`;
  if (everManaged && record.mode === "unmanaged" && drained === undefined)
    return `subject ${path} was managed and is unmanaged without a drained removal`;
  if (
    record.priorDigest === null &&
    record.mode === "unmanaged" &&
    (everManaged || drained !== undefined)
  )
    return `subject ${path} first unmanaged version cannot be everManaged or carry a drained removal`;
  return drained !== undefined && drained.drainedAtMs > record.updatedAtMs
    ? `subject ${path} drainedAtMs is after updatedAtMs`
    : null;
}

function subjectRecordRulesProblem(
  path: string,
  record: ModeRecord,
  everManaged: boolean,
  commitHeight: number,
  createdAtMs: number,
): string | null {
  if (path.startsWith("repos/") && record.trackerBinding !== undefined)
    return `subject ${path} is a repository record carrying a trackerBinding`;
  const drainProblem = subjectDrainRulesProblem(path, record, everManaged);
  if (drainProblem !== null) return drainProblem;
  if (
    everManaged &&
    record.mode === "unmanaged" &&
    record.authorityGeneration < 1
  )
    return `subject ${path} was managed and cannot be at authorityGeneration 0`;
  if (record.updatedAtMs > createdAtMs)
    return `subject ${path} updatedAtMs is after checkpoint createdAtMs`;
  return commitHeight === 1 && record.priorDigest !== null
    ? `subject ${path} at commitHeight 1 carries a priorDigest`
    : null;
}

function subjectEntryProblem(
  path: string,
  rawEntry: unknown,
  commitHeight: number,
  createdAtMs: number,
): string | null {
  if (!isSubjectPath(path))
    return `has an invalid subject path ${JSON.stringify(path)}`;
  const entry = objectFields(rawEntry);
  if (entry === null) return `subject ${path} is not a JSON object`;
  const problem = fieldsProblem(entry, {
    digest: isDigest,
    record: (r) => modeRecordObjectProblem(r) === null,
    everManaged: (v) => typeof v === "boolean",
  });
  if (problem !== null) return `subject ${path} ${problem}`;
  return subjectRecordRulesProblem(
    path,
    entry.record as ModeRecord,
    entry.everManaged as boolean,
    commitHeight,
    createdAtMs,
  );
}

function subjectsProblem(
  rawSubjects: Record<string, unknown>,
  commitHeight: number,
  createdAtMs: number,
): string | null {
  for (const [path, rawEntry] of Object.entries(rawSubjects)) {
    const problem = subjectEntryProblem(
      path,
      rawEntry,
      commitHeight,
      createdAtMs,
    );
    if (problem !== null) return problem;
  }
  return null;
}

function sequenceLinksProblem(checkpoint: Checkpoint): string | null {
  const prior = checkpoint.priorCheckpoint;
  if (checkpoint.sequence === 1)
    return prior === null ? null : "has sequence 1 with a priorCheckpoint";
  if (prior === null)
    return `has sequence ${checkpoint.sequence} without priorCheckpoint`;
  if (prior.sequence !== checkpoint.sequence - 1)
    return "does not link to sequence - 1";
  if (prior.commitOid === prior.atCommit)
    return "priorCheckpoint names the same commit as its atCommit";
  if (prior.atCommit === checkpoint.atCommit)
    return "names the same atCommit as its priorCheckpoint";
  return null;
}

function commitHeightProblem(checkpoint: Checkpoint): string | null {
  if (checkpoint.commitHeight < checkpoint.sequence)
    return "has commitHeight lower than sequence";
  if (checkpoint.commitHeight === 1) {
    if (checkpoint.atCommit !== checkpoint.rootCommit)
      return "has commitHeight 1 but atCommit differs from rootCommit";
    return checkpoint.priorCheckpoint === null
      ? null
      : "has commitHeight 1 with a priorCheckpoint";
  }
  return checkpoint.atCommit === checkpoint.rootCommit
    ? "names rootCommit at commitHeight > 1"
    : null;
}

function declarationMetaProblem(checkpoint: Checkpoint): string | null {
  const decl = checkpoint.declaration;
  if (decl === null) return null;
  if (decl.record.updatedAtMs > checkpoint.createdAtMs)
    return "declaration updatedAtMs is after checkpoint createdAtMs";
  return checkpoint.commitHeight === 1 && decl.record.priorDigest !== null
    ? "declaration at commitHeight 1 carries a priorDigest"
    : null;
}

function internalConsistencyProblem(checkpoint: Checkpoint): string | null {
  return (
    sequenceLinksProblem(checkpoint) ??
    commitHeightProblem(checkpoint) ??
    declarationMetaProblem(checkpoint) ??
    subjectsProblem(
      checkpoint.subjects as unknown as Record<string, unknown>,
      checkpoint.commitHeight,
      checkpoint.createdAtMs,
    )
  );
}

/** Parses `text` as a canonical `Checkpoint` or reports why it is corrupt. */
export function parseCheckpoint(text: string): Parsed<Checkpoint> {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch (error) {
    return { ok: false, problem: `is not JSON (${String(error)})` };
  }
  const fields = objectFields(value);
  if (fields === null) return { ok: false, problem: "is not a JSON object" };
  const shapeIssue = fieldsProblem(fields, TOP_LEVEL_CHECKS);
  if (shapeIssue !== null) return { ok: false, problem: shapeIssue };
  const checkpoint = fields as unknown as Checkpoint;
  const consistencyIssue = internalConsistencyProblem(checkpoint);
  if (consistencyIssue !== null)
    return { ok: false, problem: consistencyIssue };
  return serializeCheckpoint(checkpoint) === text
    ? { ok: true, value: checkpoint }
    : {
        ok: false,
        problem:
          "is not canonical (one line, fixed key order, sorted subjects, final newline)",
      };
}

/** Whether two checkpoint registry bindings match. */
function sameCheckpointRegistry(
  a: CheckpointRegistry,
  b: Pick<RegistryLocation, "forgeId" | "ownerId" | "repository" | "branch">,
): boolean {
  return (
    a.forgeId === b.forgeId &&
    a.ownerId === b.ownerId &&
    a.repository === b.repository &&
    a.branch === b.branch
  );
}

/** Verifies that `checkpoint` is bound to `location` and validly signed by a trusted key in `keys`. */
export async function verifyCheckpointAuthority(
  checkpoint: Checkpoint,
  location: RegistryLocation,
  keys: readonly CheckpointPublicKey[],
): Promise<void> {
  if (!sameCheckpointRegistry(checkpoint.registry, location))
    refuse(
      `checkpoint-untrusted: checkpoint ${checkpoint.sequence} belongs to another registry or branch`,
    );
  const trusted = keys.find((key) => key.keyId === checkpoint.authority.keyId);
  if (trusted === undefined)
    refuse(
      `checkpoint-untrusted: checkpoint key ${checkpoint.authority.keyId} is not a trusted checkpoint authority`,
    );
  const bytes = checkpointSigningBytes(
    checkpoint,
    checkpoint.authority.keyId,
    checkpoint.authority.algorithm,
  );
  const checked = await verifyEd25519Signature(
    trusted.publicKey,
    checkpoint.authority.signature,
    bytes,
  );
  if (!checked.ok)
    refuse(
      `checkpoint-untrusted: checkpoint ${checkpoint.sequence} could not verify signature for key ${checkpoint.authority.keyId} (${checked.problem})`,
      checked.cause,
    );
  if (!checked.valid)
    refuse(
      `checkpoint-untrusted: checkpoint ${checkpoint.sequence} has an invalid signature for key ${checkpoint.authority.keyId}`,
    );
}

function requireDrainWindow(
  path: string,
  prev: ModeRecord,
  next: ModeRecord,
  nextSeq: number,
): void {
  const drain = next.drainedRemoval;
  if (drain === undefined)
    refuse(
      `checkpoint-disputed: checkpoint ${nextSeq} removes a managed binding on ${path} without a drained removal`,
    );
  if (
    drain.drainedAtMs < prev.updatedAtMs ||
    drain.drainedAtMs > next.updatedAtMs
  )
    refuse(
      `checkpoint-disputed: checkpoint ${nextSeq} records a drain outside the binding transition on ${path}`,
    );
}

function checkDrainedTransition(
  path: string,
  prev: ModeRecord,
  next: ModeRecord,
  nextSeq: number,
): void {
  if (prev.mode === "managed" && next.mode === "unmanaged") {
    requireDrainWindow(path, prev, next, nextSeq);
    return;
  }
  if (
    prev.mode === "unmanaged" &&
    next.mode === "unmanaged" &&
    !sameDrainedRemoval(prev.drainedRemoval, next.drainedRemoval)
  ) {
    if (next.authorityGeneration < prev.authorityGeneration + 2)
      refuse(
        `checkpoint-disputed: checkpoint ${nextSeq} alters drained removal on ${path} without an intervening managed generation`,
      );
    requireDrainWindow(path, prev, next, nextSeq);
  }
}

function checkChangedSubject(
  path: string,
  prev: CheckpointSubjectEntry,
  next: CheckpointSubjectEntry,
  singleCommitStep: boolean,
  nextSeq: number,
  prevSeq: number,
): void {
  if (next.record.priorDigest === null)
    refuse(
      `checkpoint-disputed: checkpoint ${nextSeq} resets priorDigest to null on ${path}`,
    );
  if (singleCommitStep && next.record.priorDigest !== prev.digest)
    refuse(
      `checkpoint-disputed: checkpoint ${nextSeq} does not link ${path} to checkpoint ${prevSeq}'s digest`,
    );
  if (next.record.authorityGeneration < prev.record.authorityGeneration)
    refuse(
      `checkpoint-disputed: checkpoint ${nextSeq} lowers the authority generation of ${path}`,
    );
  const identityChanged =
    next.record.mode !== prev.record.mode ||
    next.record.pinnedInstanceId !== prev.record.pinnedInstanceId ||
    !sameTrackerBinding(prev.record.trackerBinding, next.record.trackerBinding);
  if (
    identityChanged &&
    next.record.authorityGeneration <= prev.record.authorityGeneration
  )
    refuse(
      `checkpoint-disputed: checkpoint ${nextSeq} changes mode, pinned instance or tracker binding of ${path} without a higher generation`,
    );
  if (next.record.updatedAtMs < prev.record.updatedAtMs)
    refuse(
      `checkpoint-disputed: checkpoint ${nextSeq} moves update time back on ${path}`,
    );
  checkDrainedTransition(path, prev.record, next.record, nextSeq);
  if (next.record.priorDigest === prev.digest) {
    const problem = modeTransitionProblem(prev.record, next.record);
    if (problem !== null)
      refuse(
        `checkpoint-disputed: checkpoint ${nextSeq} on ${path} ${problem}`,
      );
  }
}

function checkSubjectProgression(
  path: string,
  prev: CheckpointSubjectEntry,
  next: CheckpointSubjectEntry | undefined,
  singleCommitStep: boolean,
  nextSeq: number,
  prevSeq: number,
): void {
  if (next === undefined)
    refuse(
      `checkpoint-disputed: checkpoint ${nextSeq} drops ${path}, which existed at checkpoint ${prevSeq}`,
    );
  if (prev.everManaged && !next.everManaged)
    refuse(
      `checkpoint-disputed: checkpoint ${nextSeq} clears everManaged on ${path}`,
    );
  if (next.digest === prev.digest) {
    if (next.everManaged !== prev.everManaged)
      refuse(
        `checkpoint-disputed: checkpoint ${nextSeq} changes everManaged on ${path} while keeping the same digest`,
      );
    if (serializeModeRecord(next.record) !== serializeModeRecord(prev.record))
      refuse(
        `checkpoint-disputed: checkpoint ${nextSeq} alters ${path} while keeping the same digest`,
      );
    return;
  }
  checkChangedSubject(path, prev, next, singleCommitStep, nextSeq, prevSeq);
}

function checkDeclarationProgression(
  prior: Checkpoint,
  next: Checkpoint,
  singleCommitStep: boolean,
): void {
  if (prior.declaration === null) {
    if (
      singleCommitStep &&
      next.declaration !== null &&
      next.declaration.record.priorDigest !== null
    )
      refuse(
        `checkpoint-disputed: checkpoint ${next.sequence} introduces ${ORG_DEFAULT_PATH} with a priorDigest in one commit`,
      );
    return;
  }
  if (next.declaration === null)
    refuse(
      `checkpoint-disputed: checkpoint ${next.sequence} drops ${ORG_DEFAULT_PATH}, which existed at checkpoint ${prior.sequence}`,
    );
  if (next.declaration.digest === prior.declaration.digest) {
    if (
      serializeOrgDefault(next.declaration.record) !==
      serializeOrgDefault(prior.declaration.record)
    )
      refuse(
        `checkpoint-disputed: checkpoint ${next.sequence} alters ${ORG_DEFAULT_PATH} while keeping the same digest`,
      );
    return;
  }
  if (next.declaration.record.priorDigest === null)
    refuse(
      `checkpoint-disputed: checkpoint ${next.sequence} resets priorDigest on ${ORG_DEFAULT_PATH}`,
    );
  if (
    singleCommitStep &&
    next.declaration.record.priorDigest !== prior.declaration.digest
  )
    refuse(
      `checkpoint-disputed: checkpoint ${next.sequence} does not link ${ORG_DEFAULT_PATH} to checkpoint ${prior.sequence}'s digest`,
    );
  if (
    next.declaration.record.updatedAtMs < prior.declaration.record.updatedAtMs
  )
    refuse(
      `checkpoint-disputed: checkpoint ${next.sequence} moves ${ORG_DEFAULT_PATH} update time back`,
    );
}

function checkProgressionMetadata(
  prior: Checkpoint,
  priorCommitOid: string,
  next: Checkpoint,
): boolean {
  const link = next.priorCheckpoint;
  if (
    link === null ||
    link.sequence !== prior.sequence ||
    link.commitOid !== priorCommitOid ||
    link.atCommit !== prior.atCommit
  )
    refuse(
      `checkpoint-disputed: checkpoint ${next.sequence} does not match prior checkpoint ${prior.sequence}`,
    );
  if (next.sequence !== prior.sequence + 1)
    refuse(
      `checkpoint-disputed: checkpoint ${next.sequence} does not follow sequence ${prior.sequence}`,
    );
  if (next.rootCommit !== prior.rootCommit)
    refuse(
      `checkpoint-disputed: checkpoint ${next.sequence} changes rootCommit from ${prior.rootCommit} to ${next.rootCommit}`,
    );
  if (!sameCheckpointRegistry(next.registry, prior.registry))
    refuse(
      `checkpoint-disputed: checkpoint ${next.sequence} changes registry identity`,
    );
  if (next.createdAtMs < prior.createdAtMs)
    refuse(
      `checkpoint-disputed: checkpoint ${next.sequence} moves createdAtMs back`,
    );
  return next.atCommit === priorCommitOid;
}

function checkProgressionHeight(
  prior: Checkpoint,
  priorCommitOid: string,
  next: Checkpoint,
  singleCommitStep: boolean,
): void {
  if (singleCommitStep) {
    if (next.commitHeight !== prior.commitHeight + 1)
      refuse(
        `checkpoint-disputed: checkpoint ${next.sequence} has wrong commitHeight for a checkpoint directly on ${priorCommitOid}`,
      );
    return;
  }
  if (next.commitHeight <= prior.commitHeight + 1)
    refuse(
      `checkpoint-disputed: checkpoint ${next.sequence} does not advance commitHeight past checkpoint ${prior.sequence}`,
    );
}

function checkNewSubjectsSingleStep(prior: Checkpoint, next: Checkpoint): void {
  for (const [path, nextEntry] of Object.entries(next.subjects)) {
    if (
      !Object.hasOwn(prior.subjects, path) &&
      nextEntry.record.priorDigest !== null
    )
      refuse(
        `checkpoint-disputed: checkpoint ${next.sequence} introduces ${path} with a priorDigest in one commit`,
      );
  }
}

/** Verifies continuity and append-only invariants from `prior` (at `priorCommitOid`) to `next`. */
export function verifyCheckpointProgression(
  prior: Checkpoint,
  priorCommitOid: string,
  next: Checkpoint,
): void {
  const singleCommitStep = checkProgressionMetadata(
    prior,
    priorCommitOid,
    next,
  );
  checkProgressionHeight(prior, priorCommitOid, next, singleCommitStep);
  checkDeclarationProgression(prior, next, singleCommitStep);
  for (const [path, prevEntry] of Object.entries(prior.subjects)) {
    checkSubjectProgression(
      path,
      prevEntry,
      Object.hasOwn(next.subjects, path) ? next.subjects[path] : undefined,
      singleCommitStep,
      next.sequence,
      prior.sequence,
    );
  }
  if (singleCommitStep) checkNewSubjectsSingleStep(prior, next);
}
