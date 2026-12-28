// Scope: the two record formats the registry holds, parsed strictly and
// written canonically: one line of JSON with a fixed key order and a final
// newline, so the digest of a version is reproducible and a version that is
// not in that form (or carries an unknown key, a wrong type or an unsafe
// integer) is corrupt.
import { idProblem } from "./subjects.ts";

export interface DrainedRemoval {
  authorizedBy: string;
  drainedAtMs: number;
}

/** The target repository pinned by a managed tracker binding, by stable IDs. */
export interface TargetRepository {
  forgeId: string;
  ownerId: string;
  repoId: string;
}

/** The target repository and namespace identity bound to a managed tracker record. */
export interface TrackerBinding {
  /** The repository a person confirmed first. */
  targetRepository: TargetRepository;
  /** Every other repository a person confirmed for the namespace, in that order. */
  moreRepositories?: readonly TargetRepository[];
  namespaceKey: string;
  namespaceName: string;
}

/** One version of a subject's record (`repos/<repoId>.json`, `trackers/<hash>.json`). */
export interface ModeRecord {
  /** 2 exactly when the tracker binding names more than one repository. */
  schemaVersion: 1 | 2;
  mode: "managed" | "unmanaged";
  /** Non-null exactly when the mode is managed. */
  pinnedInstanceId: string | null;
  authorityGeneration: number;
  updatedAtMs: number;
  /** The SHA-256 of the previous version's exact bytes; null only for the first. */
  priorDigest: string | null;
  /** Required on a change from managed to unmanaged. */
  drainedRemoval?: DrainedRemoval;
  /** Optional on a managed tracker record: pins target repository and namespace identity. */
  trackerBinding?: TrackerBinding;
}

/** The never-enrolled declaration for a namespace's repositories (`org-default.json`). */
export interface OrgDefault {
  schemaVersion: 1;
  mode: "unmanaged";
  neverEnrolled: true;
  updatedAtMs: number;
  priorDigest: string | null;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; problem: string };

type Check = (value: unknown) => boolean;
type Fields = Record<string, unknown>;

const DIGEST = /^[0-9a-f]{64}$/;

/** Whether `value` is a lowercase 64-character hex SHA-256 digest. */
export const isDigest = (value: unknown): value is string =>
  typeof value === "string" && DIGEST.test(value);

/** Whether `value` is a safe integer >= 0: a generation, a time or a count. */
export const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const isDigestOrNull: Check = (value) => value === null || isDigest(value);

const DRAINED_FIELDS: Record<string, Check> = {
  authorizedBy: (value) => idProblem(value) === null,
  drainedAtMs: isCount,
};

const TARGET_REPO_FIELDS: Record<string, Check> = {
  forgeId: (value) => idProblem(value) === null,
  ownerId: (value) => idProblem(value) === null,
  repoId: (value) => idProblem(value) === null,
};

const MAX_LABEL_LENGTH = 256;
/** The most repositories that one namespace's issues are worked in. */
export const MAX_CONFIRMED_REPOSITORIES = 100;

function isNamespaceLabel(value: unknown): boolean {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_LABEL_LENGTH
  )
    return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false;
  }
  return true;
}

const isTargetRepository: Check = (value) => {
  const fields = objectFields(value);
  return fields !== null && fieldsProblem(fields, TARGET_REPO_FIELDS) === null;
};

const TRACKER_BINDING_FIELDS: Record<string, Check> = {
  targetRepository: isTargetRepository,
  namespaceKey: isNamespaceLabel,
  namespaceName: isNamespaceLabel,
};

/** Why `value` is not a valid `TrackerBinding`, or null when it is. */
export function trackerBindingProblem(value: unknown): string | null {
  const fields = objectFields(value);
  if (fields === null) return "is not a JSON object";
  const problem = fieldsProblem(fields, TRACKER_BINDING_FIELDS, {
    moreRepositories: (more) =>
      Array.isArray(more) && more.length > 0 && more.every(isTargetRepository),
  });
  if (problem !== null) return problem;
  const confirmed = confirmedRepositories(value as TrackerBinding);
  if (confirmed.length > MAX_CONFIRMED_REPOSITORIES)
    return `names more than ${MAX_CONFIRMED_REPOSITORIES} repositories`;
  const isRepeated = confirmed.some((repository, at) =>
    confirmed
      .slice(at + 1)
      .some((other) => sameTargetRepository(repository, other)),
  );
  return isRepeated ? "names a repository twice" : null;
}

/** Every repository a person confirmed for the namespace, the first one first. */
export const confirmedRepositories = (
  binding: TrackerBinding | undefined,
): readonly TargetRepository[] =>
  binding === undefined
    ? []
    : [binding.targetRepository, ...(binding.moreRepositories ?? [])];

/** Whether a person confirmed `repository` for the binding's namespace. */
export const confirmsRepository = (
  binding: TrackerBinding | undefined,
  repository: TargetRepository,
): boolean =>
  confirmedRepositories(binding).some((confirmed) =>
    sameTargetRepository(confirmed, repository),
  );

/** `binding` with one more confirmed repository. */
export const withRepository = (
  binding: TrackerBinding,
  repository: TargetRepository,
): TrackerBinding => ({
  ...binding,
  moreRepositories: [...(binding.moreRepositories ?? []), repository],
});

/** Whether two optional target repositories name the same stable IDs. */
export function sameTargetRepository(
  a: TargetRepository | undefined,
  b: TargetRepository | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.forgeId === b.forgeId && a.ownerId === b.ownerId && a.repoId === b.repoId
  );
}

/** Whether two optional `trackerBinding` blocks are identical. */
export function sameTrackerBinding(
  a: TrackerBinding | undefined,
  b: TrackerBinding | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  const others = confirmedRepositories(b);
  const confirmed = confirmedRepositories(a);
  return (
    confirmed.length === others.length &&
    confirmed.every((one, at) => sameTargetRepository(one, others[at])) &&
    a.namespaceKey === b.namespaceKey &&
    a.namespaceName === b.namespaceName
  );
}

const RECORD_FIELDS: Record<string, Check> = {
  schemaVersion: (value) => value === 1 || value === 2,
  mode: (value) => value === "managed" || value === "unmanaged",
  pinnedInstanceId: (value) => value === null || idProblem(value) === null,
  authorityGeneration: isCount,
  updatedAtMs: isCount,
  priorDigest: isDigestOrNull,
};

const ORG_DEFAULT_FIELDS: Record<string, Check> = {
  schemaVersion: (value) => value === 1,
  mode: (value) => value === "unmanaged",
  neverEnrolled: (value) => value === true,
  updatedAtMs: isCount,
  priorDigest: isDigestOrNull,
};

/** `value`'s fields when it is a JSON object, or null. */
export function objectFields(value: unknown): Fields | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : null;
}

/** The first field `checks` refuses: a present field its check fails, or an absent one when `required`. */
function invalidField(
  fields: Fields,
  checks: Record<string, Check>,
  required: boolean,
): string | undefined {
  return Object.entries(checks).find(([key, check]) =>
    Object.hasOwn(fields, key) ? !check(fields[key]) : required,
  )?.[0];
}

/** Why `fields` does not hold exactly the `required` fields (plus any `optional` ones) with valid values. */
export function fieldsProblem(
  fields: Fields,
  required: Record<string, Check>,
  optional: Record<string, Check> = {},
): string | null {
  const unknown = Object.keys(fields).find(
    (key) => !Object.hasOwn(required, key) && !Object.hasOwn(optional, key),
  );
  if (unknown !== undefined)
    return `has an unknown field ${JSON.stringify(unknown)}`;
  const invalid =
    invalidField(fields, required, true) ??
    invalidField(fields, optional, false);
  return invalid === undefined ? null : `has a missing or invalid ${invalid}`;
}

const isDrainedRemoval: Check = (value) => {
  const fields = objectFields(value);
  return fields !== null && fieldsProblem(fields, DRAINED_FIELDS) === null;
};

const isTrackerBinding: Check = (value) =>
  trackerBindingProblem(value) === null;

/** The mode rules a record's fields must also hold. */
function modeProblem(fields: Fields): string | null {
  const managed = fields.mode === "managed";
  if (managed === (fields.pinnedInstanceId === null))
    return managed
      ? "is managed but pins no instance"
      : "is unmanaged but pins an instance";
  if (managed && Object.hasOwn(fields, "drainedRemoval"))
    return "is managed but carries a drained removal";
  return !managed && Object.hasOwn(fields, "trackerBinding")
    ? "is unmanaged but carries a tracker binding"
    : null;
}

/** The schema version of a record with this tracker binding. A record of one
 * repository keeps the first version, which every release reads. */
export const schemaVersionOf = (
  binding: TrackerBinding | undefined,
): ModeRecord["schemaVersion"] =>
  binding?.moreRepositories === undefined ? 1 : 2;

const versionProblem = ({
  schemaVersion,
  trackerBinding,
}: Fields): string | null =>
  schemaVersion ===
  schemaVersionOf(trackerBinding as TrackerBinding | undefined)
    ? null
    : "has a schemaVersion that does not fit its tracker binding";

/** `text` as `T` when it is one JSON object that holds `problemOf`'s rules and is written canonically. */
function parseCanonical<T>(
  text: string,
  problemOf: (fields: Fields) => string | null,
  serialize: (value: T) => string,
): Parsed<T> {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch (error) {
    return { ok: false, problem: `is not JSON (${String(error)})` };
  }
  const fields = objectFields(value);
  const problem = fields === null ? "is not a JSON object" : problemOf(fields);
  if (problem !== null) return { ok: false, problem };
  const parsed = fields as unknown as T;
  return serialize(parsed) === text
    ? { ok: true, value: parsed }
    : {
        ok: false,
        problem: "is not canonical (one line, fixed key order, final newline)",
      };
}

/** Why `value` is not a valid `ModeRecord` object, or null when it is. */
export function modeRecordObjectProblem(value: unknown): string | null {
  const fields = objectFields(value);
  if (fields === null) return "is not a JSON object";
  return (
    fieldsProblem(fields, RECORD_FIELDS, {
      drainedRemoval: isDrainedRemoval,
      trackerBinding: isTrackerBinding,
    }) ??
    modeProblem(fields) ??
    versionProblem(fields)
  );
}

/** Why `value` is not a valid `OrgDefault` object, or null when it is. */
export function orgDefaultObjectProblem(value: unknown): string | null {
  const fields = objectFields(value);
  if (fields === null) return "is not a JSON object";
  return fieldsProblem(fields, ORG_DEFAULT_FIELDS);
}

const canonicalRepository = ({
  forgeId,
  ownerId,
  repoId,
}: TargetRepository): TargetRepository => ({ forgeId, ownerId, repoId });

/** `record` as an object with canonical key order (for serialization and embedding in checkpoints). */
export function canonicalModeRecord(record: ModeRecord): ModeRecord {
  const removal = record.drainedRemoval;
  const tracker = record.trackerBinding;
  return {
    schemaVersion: record.schemaVersion,
    mode: record.mode,
    pinnedInstanceId: record.pinnedInstanceId,
    authorityGeneration: record.authorityGeneration,
    updatedAtMs: record.updatedAtMs,
    priorDigest: record.priorDigest,
    ...(removal === undefined
      ? {}
      : {
          drainedRemoval: {
            authorizedBy: removal.authorizedBy,
            drainedAtMs: removal.drainedAtMs,
          },
        }),
    ...(tracker === undefined
      ? {}
      : {
          trackerBinding: {
            targetRepository: canonicalRepository(tracker.targetRepository),
            ...(tracker.moreRepositories === undefined
              ? {}
              : {
                  moreRepositories:
                    tracker.moreRepositories.map(canonicalRepository),
                }),
            namespaceKey: tracker.namespaceKey,
            namespaceName: tracker.namespaceName,
          },
        }),
  };
}

/** `value` as an object with canonical key order. */
export function canonicalOrgDefault(value: OrgDefault): OrgDefault {
  return {
    schemaVersion: value.schemaVersion,
    mode: value.mode,
    neverEnrolled: value.neverEnrolled,
    updatedAtMs: value.updatedAtMs,
    priorDigest: value.priorDigest,
  };
}

export function serializeModeRecord(record: ModeRecord): string {
  return `${JSON.stringify(canonicalModeRecord(record))}\n`;
}

export function serializeOrgDefault(value: OrgDefault): string {
  return `${JSON.stringify(canonicalOrgDefault(value))}\n`;
}

export function parseModeRecord(text: string): Parsed<ModeRecord> {
  return parseCanonical(
    text,
    (fields) => modeRecordObjectProblem(fields),
    serializeModeRecord,
  );
}

export function parseOrgDefault(text: string): Parsed<OrgDefault> {
  return parseCanonical(
    text,
    (fields) => orgDefaultObjectProblem(fields),
    serializeOrgDefault,
  );
}
