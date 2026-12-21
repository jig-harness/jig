// Scope: how signed files of a rolling upgrade enter this Hub: release
// manifests, transitions, revocations and the statement that the revocations
// are complete. Nothing unsigned is kept, and a revocation takes effect with the
// decision that records it.
import {
  type Checked,
  FRESHNESS_SCHEMA,
  RELEASE_MANIFEST_SCHEMA,
  releaseProblem,
  revokedBy,
  REVOCATION_SCHEMA,
  TRANSITION_SCHEMA,
  type TrustRoot,
  verifyFreshness,
  verifyManifest,
  verifyRevocation,
  verifyTransition,
} from "@jig/protocol/rolling-upgrade";
import { sql } from "drizzle-orm/sql";
import { changed, first, type Queries, safeInteger } from "./connection.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { canonicalJson } from "./records.ts";
import {
  readHandover,
  readManifest,
  readRevocations,
  readState,
  readTransition,
  recordAudit,
  type RolloutState,
  settleHandover,
  writeState,
} from "./rollout-rows.ts";

export interface RolloutTrust {
  readonly roots: readonly TrustRoot[];
  /** How old the last check of the revocations may be. */
  readonly revocationMaxAgeMs: number;
}

export interface RolloutRefusal {
  readonly ok: false;
  readonly code: "rollout-refused";
  readonly reason: string;
}

export const refused = (reason: string): RolloutRefusal => ({
  ok: false,
  code: "rollout-refused",
  reason,
});

/** The state before the first rollout, on a Hub that runs `hubDigest`. */
const firstState = (hubDigest: string): RolloutState => ({
  generation: 0,
  state: "idle",
  transitionId: null,
  because: null,
  hubDigest,
  approvedBy: null,
  approvedUntilMs: null,
  maxUnavailable: 1,
  revocationsCheckedMs: null,
  revocationsDueMs: null,
  revocationFloor: 0,
});

/** Files are recorded in this order, so one command can bring a release, what
 * was revoked and the transition that needs both. */
const ORDER = [
  RELEASE_MANIFEST_SCHEMA,
  REVOCATION_SCHEMA,
  FRESHNESS_SCHEMA,
  TRANSITION_SCHEMA,
] as const;
type FileSchema = (typeof ORDER)[number];

const schemaOf = (file: unknown): FileSchema | undefined => {
  const schema =
    typeof file === "object" && file !== null && "schema" in file
      ? file.schema
      : undefined;
  return ORDER.find((known) => known === schema);
};

const accepted = <T>(checked: Checked<T>): T | RolloutRefusal =>
  checked.ok ? checked.value : refused(`${checked.code}: ${checked.reason}`);

const isRefusal = (value: unknown): value is RolloutRefusal =>
  typeof value === "object" &&
  value !== null &&
  "code" in value &&
  value.code === "rollout-refused";

interface Recording {
  readonly tx: Queries;
  readonly trust: RolloutTrust;
  readonly nowMs: number;
  state: RolloutState;
}

/** What each kind of file adds, as a name for the answer. A refusal ends the
 * whole decision, so no half of a delivery is kept. */
const record: Readonly<
  Record<
    FileSchema,
    (recording: Recording, file: unknown) => string | RolloutRefusal
  >
> = {
  [RELEASE_MANIFEST_SCHEMA]({ tx, trust, nowMs }, file) {
    const read = accepted(verifyManifest(file, trust.roots));
    if (isRefusal(read)) return read;
    const { digest, manifest } = read;
    if (revokedBy(readRevocations(tx), { manifests: [digest] }))
      return refused(`release ${digest} is revoked`);
    tx.run(sql`INSERT INTO rollout_manifest(p,digest,sequence,body,recorded_ms)
      VALUES ('directory',${digest},${manifest.sequence},${canonicalJson(file)},${nowMs})
      ON CONFLICT DO NOTHING`);
    return `release ${digest}`;
  },

  [REVOCATION_SCHEMA]({ tx, trust, nowMs }, file) {
    const read = accepted(verifyRevocation(file, trust.roots));
    if (isRefusal(read)) return read;
    const { revocationId, sequence } = read.revocation;
    const body = canonicalJson(file);
    const known = first<{ body: string }>(
      tx,
      sql`SELECT body FROM rollout_revocation WHERE p='directory' AND revocation_id=${revocationId}`,
    );
    if (known && known.body !== body)
      return refused(
        `revocation ${revocationId} is already recorded otherwise`,
      );
    if (!known)
      tx.run(sql`INSERT INTO rollout_revocation(p,revocation_id,sequence,body,recorded_ms)
        VALUES ('directory',${revocationId},${sequence},${body},${nowMs})`);
    return `revocation ${revocationId}`;
  },

  [FRESHNESS_SCHEMA](recording, file) {
    const { tx, trust, nowMs, state } = recording;
    const read = accepted(
      verifyFreshness(file, readRevocations(tx), trust.roots, {
        nowMs,
        maxAgeMs: trust.revocationMaxAgeMs,
        last: {
          highestSequence: state.revocationFloor,
          checkedAtMs: state.revocationsCheckedMs ?? 0,
        },
      }),
    );
    if (isRefusal(read)) return read;
    recording.state = {
      ...state,
      revocationFloor: read.highestSequence,
      revocationsCheckedMs: read.checkedAtMs,
      revocationsDueMs: read.checkedAtMs + trust.revocationMaxAgeMs,
    };
    return `revocations complete to ${read.highestSequence}`;
  },

  [TRANSITION_SCHEMA]({ tx, trust, nowMs }, file) {
    const last = first<{ highest: bigint | null }>(
      tx,
      sql`SELECT max(sequence) AS highest FROM rollout_transition WHERE p='directory'`,
    );
    const read = accepted(
      verifyTransition(file, trust.roots, nowMs, Number(last?.highest ?? 0)),
    );
    if (isRefusal(read)) return read;
    const { transition } = read;
    const {
      transitionId,
      sequence,
      predecessorTransitionId: before,
    } = transition;
    if (before !== undefined && !readTransition(tx, before))
      return refused(`its predecessor ${before} is not recorded here`);
    if (readTransition(tx, transitionId))
      return refused(`transition ${transitionId} is already recorded`);
    const source = readManifest(tx, transition.sourceManifestDigest);
    const target = readManifest(tx, transition.targetManifestDigest);
    if (!source || !target)
      return refused("add the manifests of both its releases first");
    const problem = releaseProblem(
      transition,
      { manifest: source, digest: transition.sourceManifestDigest },
      { manifest: target, digest: transition.targetManifestDigest },
    );
    if (problem) return refused(problem);
    tx.run(sql`INSERT INTO rollout_transition(p,transition_id,sequence,body,recorded_ms)
      VALUES ('directory',${transitionId},${sequence},${canonicalJson(file)},${nowMs})`);
    return `transition ${transitionId}`;
  },
};

/** Why none of these packages may be installed or started. */
export function revokedAmong(
  tx: Queries,
  components: readonly string[],
): string | undefined {
  const hit = revokedBy(readRevocations(tx), { components });
  return hit && `revocation ${hit.revocationId} names ${hit.what}`;
}

/** The revocation that a rollout under way must not go past. */
export function revokedRollout(tx: Queries, { transitionId }: RolloutState) {
  const transition = readTransition(tx, transitionId);
  if (!transition) return undefined;
  // A revoked source is a reason to go on, so only what it leads to counts.
  const { targetManifestDigest } = transition;
  const target = readManifest(tx, targetManifestDigest);
  const hit = revokedBy(readRevocations(tx), {
    transitions: [transition.transitionId],
    manifests: [targetManifestDigest],
    components: target?.components.map(({ digest }) => digest) ?? [],
  });
  return hit && `revocation ${hit.revocationId} names ${hit.what}`;
}

/** Halt a rollout that a revocation names, with a handover it prepared. */
function halted(tx: Queries, state: RolloutState, nowMs: number): RolloutState {
  const because = revokedRollout(tx, state);
  if (!because) return state;
  const handover = readHandover(tx);
  if (handover) settleHandover(tx, handover, "aborted", nowMs);
  return { ...state, state: "halted", because };
}

export function rolloutFileOperations(
  mutate: RecoveryMutation,
  now: () => number,
) {
  return {
    /** Verify and record signed files, all of them or none. */
    addRolloutFiles(input: {
      readonly files: readonly unknown[];
      readonly hubDigest: string;
      readonly trust: RolloutTrust;
      readonly actor: string;
    }) {
      return mutate("directory", [], (tx, opId) => {
        const nowMs = safeInteger(now(), "Hub clock");
        const recording: Recording = {
          tx,
          trust: input.trust,
          nowMs,
          state: readState(tx) ?? firstState(input.hubDigest),
        };
        const added: string[] = [];
        const unknown = input.files.findIndex((file) => !schemaOf(file));
        if (!input.files.length || unknown >= 0)
          return refused(
            `file ${unknown + 1} is no signed file of a rolling upgrade`,
          );
        const ordered = ORDER.flatMap((schema) =>
          input.files
            .filter((file) => schemaOf(file) === schema)
            .map((file) => ({ schema, file })),
        );
        for (const { schema, file } of ordered) {
          const name = record[schema](recording, file);
          if (typeof name !== "string") return name;
          added.push(name);
        }
        writeState(tx, halted(tx, recording.state, nowMs));
        recordAudit(tx, opId, nowMs, {
          action: "add",
          actor: input.actor,
          result: "recorded",
          evidence: { added },
        });
        return { ...changed, added };
      });
    },
  };
}
