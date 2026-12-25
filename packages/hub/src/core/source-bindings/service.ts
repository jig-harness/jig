// Scope: the source-binding service one entry point (hub, dispatcher or
// harness) holds for one registry: verification, a record's versions, the three
// changes to a record, versions carried over from another place, signed checkpoint creation (`checkpoint` / `checkpointKeys`), the
// publication check (each returning a refusal as a value), and whether the
// registry holds a subject at all.
// It remembers only the last head it verified, to see a rewritten branch.
import type { VerifiedBinding } from "./binding.ts";
import {
  type ActivationInput,
  activation,
  applyChange,
  type RemovalInput,
  removal,
  type TransferInput,
  transfer,
} from "./changes.ts";
import type { CheckpointInput, VerifiedCheckpoint } from "./checkpoint.ts";
import { applyCheckpoint } from "./checkpoint-writer.ts";
import { extendRegistry, type SourceHistory } from "./extension.ts";
import type { GitRefStore } from "./git-ref-store.ts";
import { Continuity } from "./history.ts";
import {
  isCount,
  type ModeRecord,
  type TrackerBinding,
  trackerBindingProblem,
} from "./mode-record.ts";
import {
  affectedSubjects,
  decidePublication,
  type PublicationAllowed,
  type PublicationInput,
  publicationProblem,
} from "./publication.ts";
import { type Refusal, refuse, settle } from "./refusals.ts";
import { coverageProblem, type RegistryLocation } from "./registry-location.ts";
import type { CheckpointPublicKey } from "./signing.ts";
import {
  idProblem,
  type SourceSubject,
  subjectProblem,
  type TrackerSubject,
} from "./subjects.ts";
import { type Registry, readSubjectState, requireBinding } from "./verify.ts";
import { verifySubjects } from "./verify-many.ts";

export interface SourceBindings {
  /** Whether this registry holds `subject`, from its location alone (no read). */
  covers(subject: SourceSubject): boolean;
  /** A verification that `signal` stops reads nothing more and is refused. */
  verify(
    subject: SourceSubject,
    signal?: AbortSignal,
  ): Promise<VerifiedBinding | Refusal>;
  /** Verifies several subjects in one pass of the registry's head, reading a
   * bounded number of their histories at once. Each result is what `verify`
   * would return for that subject, in the input's order; the one pass deadline
   * covers them all, and a subject it does not reach is refused. */
  verifyMany(
    subjects: readonly SourceSubject[],
    signal?: AbortSignal,
  ): Promise<readonly (VerifiedBinding | Refusal)[]>;
  /** Inspect a tracker before enrollment. Null means no record and confers no authority. */
  inspectTrackerEnrollment(
    subject: TrackerSubject,
  ): Promise<VerifiedBinding | null | Refusal>;
  /** Each version of the subject's record, oldest first, back to the latest
   * checkpoint or to the first one. */
  history(subject: SourceSubject): Promise<readonly ModeRecord[] | Refusal>;
  /** Carry over the versions the registry lacks, all of them or none. */
  extend(
    histories: readonly SourceHistory[],
    signal?: AbortSignal,
  ): Promise<{ readonly added: number } | Refusal>;
  activate(
    subject: SourceSubject,
    input: ActivationInput,
    signal?: AbortSignal,
  ): Promise<VerifiedBinding | Refusal>;
  transfer(
    subject: SourceSubject,
    input: TransferInput,
    signal?: AbortSignal,
  ): Promise<VerifiedBinding | Refusal>;
  remove(
    subject: SourceSubject,
    input: RemovalInput,
    signal?: AbortSignal,
  ): Promise<VerifiedBinding | Refusal>;
  checkpoint(
    input: CheckpointInput,
    signal?: AbortSignal,
  ): Promise<VerifiedCheckpoint | Refusal>;
  checkPublication(
    input: PublicationInput,
  ): Promise<PublicationAllowed | Refusal>;
}

/** The `OP-ID-11` per-read deadline for one registry call. */
const DEFAULT_READ_DEADLINE_MS = 5_000;
/** The `OP-ID-11` total deadline for one verification pass across its reads. */
const DEFAULT_DEADLINE_MS = 15_000;

function requireNoUnresolvedSends(count: number): void {
  if (!isCount(count))
    refuse(
      "unresolved-sends-unknown: the count of unresolved sends is not a safe integer >= 0",
    );
  if (count > 0)
    refuse(`unresolved-send: ${count} send(s) may still take effect`);
}

function requireId(label: string, value: unknown): void {
  const problem = idProblem(value);
  if (problem !== null) refuse(`invalid-input: ${label} ${problem}`);
}

function requireCount(label: string, value: unknown): void {
  if (!isCount(value))
    refuse(`invalid-input: ${label} is not a safe integer >= 0`);
}

function requireTrackerBinding(
  subject: SourceSubject,
  trackerBinding: TrackerBinding | undefined,
): void {
  if (trackerBinding === undefined) return;
  if (subject.kind !== "tracker")
    refuse("invalid-input: only a tracker subject may carry a trackerBinding");
  const problem = trackerBindingProblem(trackerBinding);
  if (problem !== null) refuse(`invalid-input: trackerBinding ${problem}`);
}

function activate(
  registry: Registry,
  subject: SourceSubject,
  input: ActivationInput,
  signal?: AbortSignal,
) {
  requireNoUnresolvedSends(input.unresolvedSends);
  requireId("the instance", input.instanceId);
  if (input.authorityGeneration !== undefined)
    requireCount("the requested generation", input.authorityGeneration);
  requireTrackerBinding(subject, input.trackerBinding);
  return applyChange(registry, subject, activation(input), signal);
}

function moveBinding(
  registry: Registry,
  subject: SourceSubject,
  input: TransferInput,
  signal?: AbortSignal,
) {
  requireNoUnresolvedSends(input.unresolvedSends);
  if (input.drained !== true)
    refuse(
      "not-drained: close admissions and drain the old instance before a transfer",
    );
  requireId("the current instance", input.fromInstanceId);
  requireId("the new instance", input.toInstanceId);
  requireCount("the expected generation", input.expectedGeneration);
  requireTrackerBinding(subject, input.trackerBinding);
  return applyChange(registry, subject, transfer(input), signal);
}

function removeBinding(
  registry: Registry,
  subject: SourceSubject,
  input: RemovalInput,
  signal?: AbortSignal,
) {
  requireNoUnresolvedSends(input.unresolvedSends);
  const drained = input.drainedRemoval;
  if (drained === null)
    refuse(
      "removal-not-drained: only an owner-authorized drained removal restores local publication",
    );
  requireId("the instance", input.instanceId);
  requireId("the authorizing owner", drained.authorizedBy);
  requireCount("the drain time", drained.drainedAtMs);
  requireCount("the expected generation", input.expectedGeneration);
  return applyChange(
    registry,
    subject,
    removal({ ...input, drainedRemoval: drained }),
    signal,
  );
}

async function checkPublication(
  registry: Registry,
  input: PublicationInput,
): Promise<PublicationAllowed | Refusal> {
  const problem = publicationProblem(input);
  if (problem !== null) refuse(`invalid-publication: ${problem}`);
  const bindings: VerifiedBinding[] = [];
  for (const subject of affectedSubjects(input.target))
    bindings.push(requireBinding(await readSubjectState(registry, subject)));
  return decidePublication(input, bindings, registry.nowMs());
}

function copyCheckpointKeys(
  keys: readonly CheckpointPublicKey[] | undefined,
): readonly CheckpointPublicKey[] {
  if (keys === undefined) return [];
  if (!Array.isArray(keys)) return keys;
  return keys.map((key) =>
    typeof key === "object" && key !== null ? { ...key } : key,
  );
}

/** The service over one registry; `nowMs` is the only clock it reads. */
export function createSourceBindings(options: {
  store: GitRefStore;
  location: RegistryLocation;
  nowMs: () => number;
  deadlineMs?: number;
  readDeadlineMs?: number;
  /** Out-of-band trusted Ed25519 public keys authorized to sign registry checkpoints. */
  checkpointKeys?: readonly CheckpointPublicKey[];
}): SourceBindings {
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const readDeadlineMs = Math.min(
    options.readDeadlineMs ?? DEFAULT_READ_DEADLINE_MS,
    deadlineMs,
  );
  const registry: Registry = {
    store: options.store,
    location: options.location,
    nowMs: options.nowMs,
    deadlineMs,
    readDeadlineMs,
    checkpointKeys: copyCheckpointKeys(options.checkpointKeys),
    continuity: new Continuity(),
  };
  return {
    covers: (subject) =>
      subjectProblem(subject) === null &&
      coverageProblem(registry.location, subject) === null,
    verify: (subject, signal) =>
      settle(async () =>
        requireBinding(await readSubjectState(registry, subject, signal)),
      ),
    verifyMany: (subjects, signal) =>
      verifySubjects(registry, subjects, signal),
    inspectTrackerEnrollment: (subject) =>
      settle(async () => (await readSubjectState(registry, subject)).binding),
    history: (subject) =>
      settle(async () => (await readSubjectState(registry, subject)).versions),
    extend: (histories, signal) =>
      settle(async () => extendRegistry(registry, histories, signal)),
    activate: (subject, input, signal) =>
      settle(async () => activate(registry, subject, input, signal)),
    transfer: (subject, input, signal) =>
      settle(async () => moveBinding(registry, subject, input, signal)),
    remove: (subject, input, signal) =>
      settle(async () => removeBinding(registry, subject, input, signal)),
    checkpoint: (input, signal) =>
      settle(async () => applyCheckpoint(registry, input, signal)),
    checkPublication: (input) =>
      settle(async () => checkPublication(registry, input)),
  };
}
