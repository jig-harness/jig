// Scope: the three changes to a subject's record (first activation, transfer
// and drained removal), each written as one commit on the verified head and
// recorded by a conditional ref update against that head. A lost or
// ambiguous update is settled by reading back: the change landed, another
// subject only moved the head or the update failed without landing (retry,
// up to three updates in all), or a rival won (refuse, showing what the
// reread found).
import type { VerifiedBinding } from "./binding.ts";
import { RegistryDeniedError } from "./git-ref-store.ts";
import { descendsFrom, MAX_SEGMENT_COMMITS } from "./history.ts";
import {
  type DrainedRemoval,
  type ModeRecord,
  sameTrackerBinding,
  schemaVersionOf,
  serializeModeRecord,
  type TrackerBinding,
} from "./mode-record.ts";
import { checkStopped, isOid, type Pass, write } from "./reader.ts";
import { messageOf, refuse, refuseStale } from "./refusals.ts";
import type { SourceSubject } from "./subjects.ts";
import {
  newPass,
  type Registry,
  readSubjectState,
  requireBinding,
  type SubjectState,
} from "./verify.ts";

export interface ActivationInput {
  instanceId: string;
  /** The generation the caller expects to receive; the next one when absent. */
  authorityGeneration?: number;
  unresolvedSends: number;
  trackerBinding?: TrackerBinding;
}

export interface TransferInput {
  fromInstanceId: string;
  toInstanceId: string;
  expectedGeneration: number;
  drained: boolean;
  unresolvedSends: number;
  trackerBinding?: TrackerBinding;
}

export interface RemovalInput {
  instanceId: string;
  expectedGeneration: number;
  drainedRemoval: DrainedRemoval | null;
  unresolvedSends: number;
}

/** One change: the record it writes on a verified state (or a thrown refusal), and what a lost race is called. */
export interface Change {
  describe: string;
  lost: string;
  plan(state: SubjectState, nowMs: number): ModeRecord;
}

export const MAX_SWAPS = 3;

/** A conditional update's answer, or the error of one that failed without an answer. */
export type SwapAnswer =
  | "updated"
  | "conflict"
  | { failed: string; cause?: unknown };

/** The record that follows `state`'s at the next generation, linked to its latest version. */
export function nextRecord(
  state: Pick<SubjectState, "latest" | "recordDigest">,
  nowMs: number,
  fields: Pick<
    ModeRecord,
    "mode" | "pinnedInstanceId" | "drainedRemoval" | "trackerBinding"
  >,
): ModeRecord {
  const generation = (state.latest?.authorityGeneration ?? 0) + 1;
  if (!Number.isSafeInteger(generation))
    refuse(
      "generation-exhausted: the next authority generation is not a safe integer",
    );
  if (state.latest !== null && nowMs < state.latest.updatedAtMs)
    refuse(
      `clock-behind-registry: this clock reads ${nowMs}, before the record's ${state.latest.updatedAtMs}`,
    );
  const { drainedRemoval, trackerBinding, ...rest } = fields;
  return {
    schemaVersion: schemaVersionOf(trackerBinding),
    ...rest,
    authorityGeneration: generation,
    updatedAtMs: nowMs,
    priorDigest: state.recordDigest,
    ...(drainedRemoval === undefined ? {} : { drainedRemoval }),
    ...(trackerBinding === undefined ? {} : { trackerBinding }),
  };
}

/** Refuses unless `instanceId` holds the managed binding at `expectedGeneration`. */
function requireHeldBy(
  state: SubjectState,
  instanceId: string,
  expectedGeneration: number,
): void {
  const binding = requireBinding(state);
  if (binding.mode !== "managed" || binding.pinnedInstanceId !== instanceId)
    refuse(`not-bound: the subject is not managed by ${instanceId}`);
  if (binding.authorityGeneration !== expectedGeneration)
    refuseStale(
      `generation-mismatch: the binding is at generation ${binding.authorityGeneration}, not ${expectedGeneration}`,
      binding,
    );
}

export function activation(input: ActivationInput): Change {
  return {
    describe: `activate for ${input.instanceId}`,
    lost: "lost-activation",
    plan(state, nowMs) {
      if (state.subject.kind === "repository") requireBinding(state);
      if (state.neverEnrolled && state.subject.kind === "repository")
        refuse(
          "namespace-never-enrolled: the namespace declares its repositories never enrolled, which must stay true",
        );
      if (state.binding?.mode === "managed")
        refuseStale(
          "already-managed: a second activation is a transfer",
          state.binding,
        );
      const next = nextRecord(state, nowMs, {
        mode: "managed",
        pinnedInstanceId: input.instanceId,
        ...(input.trackerBinding === undefined
          ? {}
          : { trackerBinding: input.trackerBinding }),
      });
      if (
        input.authorityGeneration !== undefined &&
        input.authorityGeneration !== next.authorityGeneration
      )
        refuseStale(
          `generation-mismatch: the next generation is ${next.authorityGeneration}, not ${input.authorityGeneration}`,
          state.binding ?? undefined,
        );
      return next;
    },
  };
}

export function transfer(input: TransferInput): Change {
  return {
    describe: `transfer from ${input.fromInstanceId} to ${input.toInstanceId}`,
    lost: "lost-transfer",
    plan(state, nowMs) {
      requireHeldBy(state, input.fromInstanceId, input.expectedGeneration);
      const trackerBinding =
        input.trackerBinding ?? state.latest?.trackerBinding;
      return nextRecord(state, nowMs, {
        mode: "managed",
        pinnedInstanceId: input.toInstanceId,
        ...(trackerBinding === undefined ? {} : { trackerBinding }),
      });
    },
  };
}

export function removal(
  input: RemovalInput & { drainedRemoval: DrainedRemoval },
): Change {
  return {
    describe: `remove the binding of ${input.instanceId}`,
    lost: "lost-removal",
    plan(state, nowMs) {
      requireHeldBy(state, input.instanceId, input.expectedGeneration);
      const drainedAt = input.drainedRemoval.drainedAtMs;
      if (drainedAt > nowMs || drainedAt < (state.latest?.updatedAtMs ?? 0))
        refuse(
          "drained-removal-invalid: the drain must fall between the binding's last update and now",
        );
      return nextRecord(state, nowMs, {
        mode: "unmanaged",
        pinnedInstanceId: null,
        drainedRemoval: input.drainedRemoval,
      });
    },
  };
}

/** Whether the binding read back is the one `next` records. */
function landed(binding: VerifiedBinding, next: ModeRecord): boolean {
  return (
    binding.mode === next.mode &&
    binding.authorityGeneration === next.authorityGeneration &&
    (binding.mode === "unmanaged" ||
      (binding.pinnedInstanceId === next.pinnedInstanceId &&
        sameTrackerBinding(binding.trackerBinding, next.trackerBinding)))
  );
}

/** Whether nothing the subject's binding depends on changed between two reads. */
function unchanged(before: SubjectState, after: SubjectState): boolean {
  return (
    before.recordDigest === after.recordDigest &&
    before.declarationDigest === after.declarationDigest
  );
}

/** Writes `files` as one commit on `parent` and swaps the branch to it, only while
 * the branch is still at `expected`, which is the parent when left out. */
export async function swapFiles(
  registry: Registry,
  pass: Pass,
  input: {
    parent: string;
    expected?: string;
    files: Record<string, string>;
    message: string;
  },
): Promise<{ commit: string; answer: SwapAnswer }> {
  const written = await write(pass, () =>
    pass.store.writeCommit({
      parent: input.parent,
      files: input.files,
      message: input.message,
      timeMs: registry.nowMs(),
    }),
  );
  if (!written.ok || !isOid(written.value))
    refuse(
      `registry-write-failed: the commit could not be written (${written.ok ? "malformed answer" : messageOf(written.error)})`,
      written.ok ? undefined : written.error,
    );
  const commit = written.value;
  const swapped = await write(pass, () =>
    pass.store.updateRef(pass.branch, commit, input.expected ?? input.parent),
  );
  if (!swapped.ok) {
    if (!pass.signal?.aborted && swapped.error instanceof RegistryDeniedError)
      refuse(
        `registry-denied: the branch update was denied (${messageOf(swapped.error)})`,
        swapped.error,
      );
    return {
      commit,
      answer: { failed: messageOf(swapped.error), cause: swapped.error },
    };
  }
  const answer =
    swapped.value === "updated" || swapped.value === "conflict"
      ? swapped.value
      : { failed: "a malformed answer" };
  return { commit, answer };
}

/** Writes `next` on the verified head and swaps the branch to it: the swap's answer, or why it gave none. */
function swap(
  registry: Registry,
  state: SubjectState,
  next: ModeRecord,
  message: string,
  signal?: AbortSignal,
): Promise<{ commit: string; answer: SwapAnswer }> {
  return swapFiles(registry, newPass(registry, undefined, signal), {
    parent: state.head,
    files: { [state.path]: serializeModeRecord(next) },
    message,
  });
}

const CHECKPOINT_RESERVE_COMMITS = 100;

/** Keeps a recovery margin for a checkpoint operator even if no signer is available. */
export function requireRoom(
  { chain, checkpoint }: Pick<SubjectState, "chain" | "checkpoint">,
  adding = 1,
): void {
  const commits = chain.length - (checkpoint === null ? 0 : 1);
  if (commits + adding > MAX_SEGMENT_COMMITS)
    refuse(
      `checkpoint-required: the registry holds ${commits} commits since its ${checkpoint === null ? "start" : "latest checkpoint"}, and takes no change until a checkpoint is written`,
    );
  if (commits + adding > MAX_SEGMENT_COMMITS - CHECKPOINT_RESERVE_COMMITS)
    refuse(
      `checkpoint-required-soon: the change would leave fewer than ${CHECKPOINT_RESERVE_COMMITS} commits before the ${MAX_SEGMENT_COMMITS}-commit limit. Write a checkpoint before changing bindings`,
    );
}

/** Applies `change` to `subject`, verified before and read back after. */
export async function applyChange(
  registry: Registry,
  subject: SourceSubject,
  change: Change,
  signal?: AbortSignal,
): Promise<VerifiedBinding> {
  let state = await readSubjectState(registry, subject, signal);
  let lastFailure: { failed: string; cause?: unknown } | null = null;
  for (let attempt = 1; attempt <= MAX_SWAPS; attempt += 1) {
    const next = change.plan(state, registry.nowMs());
    requireRoom(state);
    const message = `${change.describe}: ${state.path} at generation ${next.authorityGeneration}`;
    const { commit, answer: outcome } = await swap(
      registry,
      state,
      next,
      `${message}\n\nAttempt: ${crypto.randomUUID()}`,
      signal,
    );
    lastFailure = typeof outcome === "object" ? outcome : null;
    const after = await readSubjectState(registry, subject);
    const commitLanded =
      outcome !== "conflict" &&
      (await descendsFrom(
        newPass(registry),
        commit,
        after.chain,
        after.checkpoint?.checkpoint.atCommit ?? null,
      ));
    if (commitLanded && after.binding && landed(after.binding, next))
      return after.binding;
    if (outcome === "updated")
      refuse(
        "readback-mismatch: the update landed but the binding read back differs",
      );
    checkStopped(signal);
    if (!unchanged(state, after))
      refuseStale(
        `${change.lost}: another writer changed the binding first`,
        after.binding ?? undefined,
      );
    state = after;
  }
  if (lastFailure !== null)
    refuse(
      `registry-update-failed: ${MAX_SWAPS} conditional updates did not land, the last without an answer (last: ${lastFailure.failed})`,
      lastFailure.cause,
    );
  return refuse(
    `registry-contended: ${MAX_SWAPS} conditional updates lost to changes of other subjects`,
  );
}
