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
import { coverageProblem, type RegistryLocation } from "./registry-location.ts";
import { type Refusal, refuse, settle } from "./refusals.ts";
import type { CheckpointPublicKey } from "./signing.ts";
import { idProblem, type SourceSubject, subjectProblem } from "./subjects.ts";
import { type Registry, readSubject } from "./verify.ts";

export interface SourceBindings {
  /** Whether this registry holds `subject`, from its location alone (no read). */
  covers(subject: SourceSubject): boolean;
  /** A verification that `signal` stops reads nothing more and is refused. */
  verify(
    subject: SourceSubject,
    signal?: AbortSignal,
  ): Promise<VerifiedBinding | Refusal>;
  /** Each version of the subject's record, oldest first, back to the latest
   * checkpoint or to the first one. */
  history(subject: SourceSubject): Promise<readonly ModeRecord[] | Refusal>;
  /** Carry over the versions the registry lacks, all of them or none. */
  extend(
    histories: readonly SourceHistory[],
  ): Promise<{ readonly added: number } | Refusal>;
  activate(
    subject: SourceSubject,
    input: ActivationInput,
  ): Promise<VerifiedBinding | Refusal>;
  transfer(
    subject: SourceSubject,
    input: TransferInput,
  ): Promise<VerifiedBinding | Refusal>;
  remove(
    subject: SourceSubject,
    input: RemovalInput,
  ): Promise<VerifiedBinding | Refusal>;
  checkpoint(input: CheckpointInput): Promise<VerifiedCheckpoint | Refusal>;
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
) {
  requireNoUnresolvedSends(input.unresolvedSends);
  requireId("the instance", input.instanceId);
  if (input.authorityGeneration !== undefined)
    requireCount("the requested generation", input.authorityGeneration);
  requireTrackerBinding(subject, input.trackerBinding);
  return applyChange(registry, subject, activation(input));
}

function moveBinding(
  registry: Registry,
  subject: SourceSubject,
  input: TransferInput,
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
  return applyChange(registry, subject, transfer(input));
}

function removeBinding(
  registry: Registry,
  subject: SourceSubject,
  input: RemovalInput,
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
    bindings.push((await readSubject(registry, subject)).binding);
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
      settle(
        async () => (await readSubject(registry, subject, signal)).binding,
      ),
    history: (subject) =>
      settle(async () => (await readSubject(registry, subject)).versions),
    extend: (histories) =>
      settle(async () => extendRegistry(registry, histories)),
    activate: (subject, input) =>
      settle(async () => activate(registry, subject, input)),
    transfer: (subject, input) =>
      settle(async () => moveBinding(registry, subject, input)),
    remove: (subject, input) =>
      settle(async () => removeBinding(registry, subject, input)),
    checkpoint: (input) => settle(async () => applyCheckpoint(registry, input)),
    checkPublication: (input) =>
      settle(async () => checkPublication(registry, input)),
  };
}
