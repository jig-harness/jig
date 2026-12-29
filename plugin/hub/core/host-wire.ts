import { parsePartition, repositoryPartition } from "./partitions.ts";
import { OWNER_EPOCH } from "./owner-proof.ts";

export const NONCE_HEADER = "x-jig-nonce";
export const KEY_HEADER = "x-jig-public-key";
export const SIGNATURE_HEADER = "x-jig-signature";
export const DAY_MS = 86_400_000;
export const JOIN_MS = 10 * 60_000;
export const CREDENTIAL_MS = 90 * DAY_MS;
export const ROTATE_MS = 14 * DAY_MS;
export const VERSION_SKEW_MS = 60 * DAY_MS;
export const REPORT_LIMIT = 500;
export const REPORT_BYTES = 1_048_576;
export const REPORT_BUSY_CODE = "report-busy";
/** A `changes` call that could not take its hold while another writer held the database; its answer names a short retry. */
export const CHANGES_BUSY_CODE = "changes-busy";
/**
 * How long the hub keeps a stored tick receipt. A host sends no receipt
 * observed longer ago than this, and drops it from its outbox.
 */
export const RECEIPT_RETENTION_MS = 7 * DAY_MS;
export const JOIN_CODE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;
export const HOST_ID = /^[a-f0-9]{32}$/;

export interface HostScope {
  readonly repositories: readonly string[];
  readonly queues: readonly string[];
}

export interface JoinRequest extends HostScope {
  readonly name: string;
  readonly user: string;
  readonly machineId: string;
  readonly version: string;
  readonly releaseAt: number;
  readonly publicKey: string;
}

export interface HelloRequest extends HostScope {
  readonly version: string;
  readonly releaseAt: number;
  readonly incarnation: string;
  readonly capabilities: readonly string[];
  readonly ownerClaims?: OwnerClaims;
}

export const OWNER_LEASES_CAPABILITY = "owner-leases-v1";

export interface OwnerClaim {
  readonly repository: string;
  readonly local: boolean;
  readonly running: boolean;
}

export interface OwnerChallenge {
  readonly repository?: string;
  readonly token: string;
  /** The designated host revokes this release before echoing the challenge. */
  readonly releaseGeneration?: number;
}

export interface OwnerClaims {
  readonly repositories: readonly OwnerClaim[];
  /** Whether absence from the inventory proves the host claims no local owner. */
  readonly complete: boolean;
  readonly challenges: readonly OwnerChallenge[];
  readonly releaseEpoch?: string;
}

export type OwnerStatus =
  | "leased"
  | "none"
  | "quarantine"
  | "releasing"
  | "disabled";

export interface OwnerLeaseAnswer {
  readonly repository: string;
  readonly owner: string | null;
  readonly leaseUntil: number | null;
  readonly drainMs: number;
  readonly status: OwnerStatus;
}

export interface ReportRecord {
  readonly repository: string;
  readonly kind: string;
  readonly key: string;
  readonly generation: number;
  readonly revision: number;
  readonly body: unknown;
}

export interface ReportRequest {
  readonly incarnation: string;
  readonly records: readonly ReportRecord[];
}

export function asObject(input: unknown): Record<string, unknown> | null {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : null;
}

function text(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    !/[\p{Cc}\p{Cf}]/u.test(value)
  );
}

function list(value: unknown, max: number): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= max &&
    value.every((part: unknown) => text(part, 255))
  );
}

/** Normalizes and validates an `owner/name` repository slug; null when invalid. */
export function repoSlug(value: string): string | null {
  const normalized = value.trim().toLowerCase();
  return repository(normalized) ? normalized : null;
}

function repository(value: unknown): value is string {
  return (
    typeof value === "string" && parsePartition(repositoryPartition(value)).ok
  );
}

/**
 * Whether `scope` covers a target in `partition`: its repository's, or, in
 * the directory, a tracker issue of `queue` (a team key, upper case).
 */
export function scopeCovers(
  scope: HostScope,
  partition: string,
  queue: string | undefined,
): boolean {
  const parsed = parsePartition(partition);
  if (!parsed.ok) return false;
  return parsed.value.kind === "repository"
    ? scope.repositories.includes(parsed.value.repository)
    : queue !== undefined && linearTeams(scope).includes(queue);
}

/**
 * The Linear team key a queue entry names, in upper case: a bare team key
 * (`ENG`) or a tracker namespace (`linear:eng`). Another tracker's namespace
 * or an empty key returns null.
 */
export function linearTeamOf(name: string): string | null {
  const team = name.toLowerCase().startsWith("linear:")
    ? name.slice("linear:".length)
    : name.includes(":")
      ? ""
      : name;
  return team === "" ? null : team.toUpperCase();
}

/**
 * The Linear teams a scope's queues name, by key in upper case: a queue
 * is a team key (`ENG`) or, as a host's `serve_defaults` names it, a
 * tracker namespace (`linear:eng`); another tracker's namespace names none.
 */
export function linearTeams(scope: Pick<HostScope, "queues">): string[] {
  return [
    ...new Set(
      scope.queues.flatMap((name) => {
        const team = linearTeamOf(name);
        return team === null ? [] : [team];
      }),
    ),
  ];
}

export function readScope(input: Record<string, unknown>): HostScope | null {
  const { repositories, queues } = input;
  if (
    !list(repositories, 500) ||
    !repositories.every(repository) ||
    !list(queues, 500)
  )
    return null;
  return {
    repositories: [...new Set(repositories.map((name) => name.toLowerCase()))],
    queues: [...new Set(queues)],
  };
}

export function readJoin(input: Record<string, unknown>): JoinRequest | null {
  const { name, user, machineId, version, releaseAt, publicKey } = input;
  const scope = readScope(input);
  if (
    !scope ||
    !text(name, 128) ||
    !text(user, 128) ||
    !text(machineId, 128) ||
    !text(version, 64) ||
    typeof releaseAt !== "number" ||
    !Number.isSafeInteger(releaseAt) ||
    !text(publicKey, 128)
  )
    return null;
  return { ...scope, name, user, machineId, version, releaseAt, publicKey };
}

function incarnationId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(value);
}

export function readHello(input: Record<string, unknown>): HelloRequest | null {
  const { version, releaseAt, incarnation, capabilities } = input;
  const ownerClaims =
    input.ownerClaims === undefined
      ? undefined
      : readOwnerClaims(input.ownerClaims);
  const scope = readScope(input);
  if (
    !scope ||
    !text(version, 64) ||
    typeof releaseAt !== "number" ||
    !Number.isSafeInteger(releaseAt) ||
    !incarnationId(incarnation) ||
    !list(capabilities, 100) ||
    ownerClaims === null
  )
    return null;
  return {
    ...scope,
    version,
    releaseAt,
    incarnation,
    capabilities,
    ...(ownerClaims === undefined ? {} : { ownerClaims }),
  };
}

/** The undo request challenges returned to a host and echoed in its next hello. */
export function readOwnerChallenges(raw: unknown): OwnerChallenge[] | null {
  if (!Array.isArray(raw) || raw.length > 500) return null;
  const result = new Map<string, OwnerChallenge>();
  for (const value of raw) {
    const challenge = readOwnerChallenge(value);
    if (challenge === null) return null;
    const key = challenge.repository ?? challenge.token;
    if (result.has(key)) return null;
    result.set(key, challenge);
  }
  return [...result.values()];
}

function readOwnerChallenge(value: unknown): OwnerChallenge | null {
  const entry = asObject(value);
  if (entry === null || !incarnationId(entry.token)) return null;
  const { repository: name, token, releaseGeneration } = entry;
  if (name === undefined)
    return releaseGeneration === undefined ? { token } : null;
  if (!repository(name)) return null;
  const slug = name.toLowerCase();
  if (releaseGeneration === undefined) return { repository: slug, token };
  if (
    typeof releaseGeneration !== "number" ||
    !Number.isSafeInteger(releaseGeneration) ||
    releaseGeneration < 1
  )
    return null;
  return { repository: slug, token, releaseGeneration };
}

function readOwnerClaims(raw: unknown): OwnerClaims | null {
  const value = asObject(raw);
  if (
    value === null ||
    typeof value.complete !== "boolean" ||
    !Array.isArray(value.repositories) ||
    value.repositories.length > 500
  )
    return null;
  const challenges = readOwnerChallenges(value.challenges ?? []);
  if (challenges === null) return null;
  const epoch = value.releaseEpoch;
  if (
    epoch !== undefined &&
    (typeof epoch !== "string" || !OWNER_EPOCH.test(epoch))
  )
    return null;
  const claims = new Map<string, OwnerClaim>();
  for (const part of value.repositories) {
    const entry = asObject(part);
    if (
      entry === null ||
      !repository(entry.repository) ||
      typeof entry.local !== "boolean" ||
      typeof entry.running !== "boolean"
    )
      return null;
    const slug = entry.repository.toLowerCase();
    if (claims.has(slug)) return null;
    claims.set(slug, {
      repository: slug,
      local: entry.local,
      running: entry.running,
    });
  }
  return {
    complete: value.complete,
    repositories: [...claims.values()],
    challenges,
    ...(epoch === undefined ? {} : { releaseEpoch: epoch }),
  };
}

/**
 * The report kind that carries the polls a host's drive passes did not make
 * while the change feed held their wait, one record per repository and day.
 */
export const DRIVE_POLLS_KIND = "drive-polls-saved";
/** The capability a hub's `hello` answer names when it accepts that kind. */
export const DRIVE_POLLS_CAPABILITY = "report-drive-polls-v1";

/**
 * The capability a hub's `hello` answer names when its `read` answers a
 * Linear queue's rows (`queue-rows`) and the teams its application sees
 * (`teams`).
 */
export const LINEAR_QUEUES_CAPABILITY = "read-linear-queues-v1";

/** A large line travels as numbered parts followed by its manifest. */
export const LINE_PART_KIND = "line-part";
export const LINE_PART_CAPABILITY = "report-line-parts-v1";
export const LATEST_LINE_KEY = "latest";
// A serialized UTF-16 code unit needs at most three UTF-8 bytes when wrapped
// as JSON. Leave room for the page and part fields. Assembly hashes at most
// LINE_PART_LIMIT * LINE_PART_UNITS * 3 UTF-8 bytes.
export const LINE_PART_UNITS = Math.floor((REPORT_BYTES - 4096) / 3);
export const LINE_PART_LIMIT = 16;
/**
 * What the hub holds per line (one repository of one host incarnation) of
 * parts whose generation is not the published one: at most one full
 * generation's parts and bytes. A part past either bound is refused with its
 * generation, and the host stages the line again.
 */
export const LINE_STAGED_PARTS = LINE_PART_LIMIT;
export const LINE_STAGED_BYTES = LINE_PART_LIMIT * REPORT_BYTES;
/** How long the hub keeps a staged part whose generation was never published. */
export const LINE_STAGED_MS = 6 * 60 * 60_000;
/** Why the hub refused a line's generation: its staging quota, or a manifest its parts do not complete. */
export type LineRefusalReason = "line-quota" | "incomplete-line";
/** A line generation the hub acknowledged without storing or publishing it. */
export interface RefusedGeneration {
  readonly repository: string;
  readonly generation: number;
  readonly reason: LineRefusalReason;
}

const REPORT_KINDS = new Set([
  "line",
  LINE_PART_KIND,
  "receipt",
  "launch",
  "outcome",
  "pickup-progress",
  "drive-ledger",
  "correspondence",
  DRIVE_POLLS_KIND,
]);

function validLinePart(
  key: string,
  generation: number,
  revision: number,
  body: Record<string, unknown>,
): boolean {
  const index = revision - generation;
  if (generation < 1 || index < 0) return false;
  if (key === LATEST_LINE_KEY) return index > 0 && body.count === index;
  return key === `${generation}:${index}` && typeof body.chunk === "string";
}

function readRecord(value: unknown): ReportRecord | null {
  const row = asObject(value);
  if (!row) return null;
  const { repository: repo, kind, key, generation, revision } = row;
  const body = asObject(row.body);
  if (
    !repository(repo) ||
    typeof kind !== "string" ||
    !REPORT_KINDS.has(kind) ||
    !text(key, 1024) ||
    typeof generation !== "number" ||
    !Number.isSafeInteger(generation) ||
    generation < 0 ||
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    body === null
  )
    return null;
  if (
    kind === LINE_PART_KIND &&
    !validLinePart(key, generation, revision, body)
  )
    return null;
  return {
    repository: repo.toLowerCase(),
    kind,
    key,
    generation,
    revision,
    body,
  };
}

export function readReport(
  input: Record<string, unknown>,
): ReportRequest | null {
  const { incarnation, records } = input;
  if (
    !incarnationId(incarnation) ||
    !Array.isArray(records) ||
    records.length < 1 ||
    records.length > REPORT_LIMIT
  )
    return null;
  const page: ReportRecord[] = [];
  let previous = 0;
  const keys = new Set<string>();
  for (const value of records) {
    const row = readRecord(value);
    if (!row || row.revision <= previous) return null;
    const key = JSON.stringify([row.repository, row.kind, row.key]);
    if (keys.has(key)) return null;
    keys.add(key);
    previous = row.revision;
    page.push(row);
  }
  return { incarnation, records: page };
}

export function signedBody(
  nonce: string,
  status: number,
  body: string,
): string {
  return JSON.stringify([nonce, status, body]);
}
