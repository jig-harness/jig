// Scope: the append-only history of a registry segment, from the latest
// verified checkpoint (or the root when none exists) to the branch head:
// the first-parent commit segment, each distinct version of a file along it,
// the append-only rules across checkpoints, and head continuity that catches
// a rewritten branch even when a checkpoint landed after the remembered head.
import { sha256Hex } from "./digest.ts";
import {
  type ModeRecord,
  type OrgDefault,
  parseModeRecord,
  parseOrgDefault,
  sameTrackerBinding,
} from "./mode-record.ts";
import {
  isBoolean,
  isCommit,
  isTextOrNull,
  type Pass,
  read,
} from "./reader.ts";
import { refuse } from "./refusals.ts";
import { ORG_DEFAULT_PATH } from "./subjects.ts";

/**
 * Bound on one uncheckpointed segment so an adapter whose chain never reaches
 * a checkpoint or root still fails closed. Checkpoints remove any lifetime cap
 * on total registry commits.
 */
export const MAX_SEGMENT_COMMITS = 10_000;

export interface Version {
  text: string;
  digest: string;
}

/** The verified state of a subject's record at a checkpoint's `atCommit`. */
export interface ModeBaseline {
  text: string;
  digest: string;
  record: ModeRecord;
  everManaged: boolean;
}

/** The verified state of `org-default.json` at a checkpoint's `atCommit`. */
export interface DeclarationBaseline {
  text: string;
  digest: string;
  record: OrgDefault;
}

/**
 * The first-parent commit chain from `head` back to `stopAt` (when non-null)
 * or to the root (when null), oldest first. Refuses merge commits, cycles,
 * missing `stopAt`, and uncheckpointed segments beyond `MAX_SEGMENT_COMMITS`,
 * which `stopAt` itself does not count towards.
 */
export async function firstParentSegment(
  pass: Pass,
  head: string,
  stopAt: string | null,
): Promise<string[]> {
  const chain: string[] = [];
  const seen = new Set<string>();
  let oid: string | undefined = head;
  while (oid !== undefined) {
    if (
      seen.has(oid) ||
      (oid !== stopAt && chain.length >= MAX_SEGMENT_COMMITS)
    )
      refuse(
        stopAt === null
          ? `history-unreadable: the chain from ${head} does not reach a root within ${MAX_SEGMENT_COMMITS} distinct commits`
          : `history-unreadable: the chain from ${head} does not reach checkpoint commit ${stopAt} within ${MAX_SEGMENT_COMMITS} distinct commits`,
      );
    seen.add(oid);
    chain.push(oid);
    if (stopAt !== null && oid === stopAt) return chain.reverse();
    const current: string = oid;
    const commit = await read(
      pass,
      `reading commit ${current}`,
      () => pass.store.readCommit(current),
      isCommit,
      "history-unreadable",
    );
    if (commit.parents.length > 1)
      refuse(
        `history-disputed: registry commit ${current} has multiple parents`,
      );
    oid = commit.parents[0];
  }
  if (stopAt !== null)
    refuse(
      `checkpoint-disputed: checkpoint commit ${stopAt} is not on the first-parent history of ${head}`,
    );
  return chain.reverse();
}

/**
 * Each distinct version of `path` along `chain`, oldest first, starting from
 * `initialText` (the verified bytes at the checkpoint's `atCommit`, or null
 * before the root). A deletion is disputed.
 */
export async function versionsOf(
  pass: Pass,
  chain: readonly string[],
  path: string,
  initialText: string | null = null,
): Promise<Version[]> {
  const versions: Version[] = [];
  for (const oid of chain) {
    const text = await read(
      pass,
      `reading ${path} at ${oid}`,
      () => pass.store.readFile(oid, path),
      isTextOrNull,
      "history-unreadable",
    );
    await appendVersion(versions, path, oid, text, initialText);
  }
  return versions;
}

/** Records the distinct text of a subject or declaration in the next commit. */
async function appendVersion(
  versions: Version[],
  path: string,
  oid: string,
  text: string | null,
  initialText: string | null,
): Promise<void> {
  if (text === (versions.at(-1)?.text ?? initialText)) return;
  if (text === null)
    refuse(`history-disputed: ${path} was deleted at commit ${oid}`);
  versions.push({ text, digest: await sha256Hex(text) });
}

/** A version must carry the digest of the one before it. */
function checkLink(
  path: string,
  number: number,
  prior: string | null,
  expected: string | null,
): void {
  if (prior !== expected)
    refuse(
      `history-disputed: version ${number} of ${path} does not carry the digest of the version before it`,
    );
}

interface Rule {
  problem: string;
  broken: (previous: ModeRecord, next: ModeRecord) => boolean;
}

/** Whether two optional `drainedRemoval` records are identical. */
export function sameDrainedRemoval(
  a: ModeRecord["drainedRemoval"],
  b: ModeRecord["drainedRemoval"],
): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.authorizedBy === b.authorizedBy && a.drainedAtMs === b.drainedAtMs;
}

const TRANSITION_RULES: readonly Rule[] = [
  {
    problem: "lowers the authority generation",
    broken: (previous, next) =>
      next.authorityGeneration < previous.authorityGeneration,
  },
  {
    problem:
      "changes the pinned instance, tracker binding or mode without a higher generation",
    broken: (previous, next) =>
      (next.mode !== previous.mode ||
        next.pinnedInstanceId !== previous.pinnedInstanceId ||
        !sameTrackerBinding(previous.trackerBinding, next.trackerBinding)) &&
      next.authorityGeneration <= previous.authorityGeneration,
  },
  {
    problem: "removes a managed binding without a drained removal",
    broken: (previous, next) =>
      previous.mode === "managed" &&
      next.mode === "unmanaged" &&
      next.drainedRemoval === undefined,
  },
  {
    problem: "records a drain outside the binding transition",
    broken: (previous, next) =>
      previous.mode === "managed" &&
      next.mode === "unmanaged" &&
      next.drainedRemoval !== undefined &&
      (next.drainedRemoval.drainedAtMs < previous.updatedAtMs ||
        next.drainedRemoval.drainedAtMs > next.updatedAtMs),
  },
  {
    problem: "alters or drops a drained removal on an unmanaged record",
    broken: (previous, next) =>
      previous.mode === "unmanaged" &&
      next.mode === "unmanaged" &&
      !sameDrainedRemoval(previous.drainedRemoval, next.drainedRemoval),
  },
  {
    problem: "moves the update time back",
    broken: (previous, next) => next.updatedAtMs < previous.updatedAtMs,
  },
];

/** Why a direct transition from `previous` to `next` breaks an append-only rule, or null when valid. */
export function modeTransitionProblem(
  previous: ModeRecord,
  next: ModeRecord,
): string | null {
  return (
    TRANSITION_RULES.find((candidate) => candidate.broken(previous, next))
      ?.problem ?? null
  );
}

function modeVersionRecord(
  path: string,
  number: number,
  version: Version,
): ModeRecord {
  const parsed = parseModeRecord(version.text);
  if (!parsed.ok)
    refuse(`record-corrupt: version ${number} of ${path} ${parsed.problem}`);
  return parsed.value;
}

function checkModeTransition(
  path: string,
  number: number,
  previous: ModeRecord | undefined,
  next: ModeRecord,
): void {
  if (previous === undefined) {
    if (next.drainedRemoval !== undefined)
      refuse(
        `history-disputed: version ${number} of ${path} records a drained removal without a prior managed binding`,
      );
    return;
  }
  const problem = modeTransitionProblem(previous, next);
  if (problem !== null)
    refuse(`history-disputed: version ${number} of ${path} ${problem}`);
}

/** Verifies one record against the immediately preceding verified state. */
export function verifyModeVersion(
  path: string,
  number: number,
  version: Version,
  previous: Pick<ModeBaseline, "digest" | "record"> | null,
): ModeRecord {
  const next = modeVersionRecord(path, number, version);
  checkLink(path, number, next.priorDigest, previous?.digest ?? null);
  checkModeTransition(path, number, previous?.record, next);
  return next;
}

/**
 * Verifies post-baseline versions of a subject's record against `baseline`
 * (null when verifying from root) and returns the resulting latest state.
 */
export function verifyModeHistoryFrom(
  path: string,
  baseline: ModeBaseline | null,
  versions: readonly Version[],
): {
  records: ModeRecord[];
  latest: ModeRecord | null;
  digest: string | null;
  everManaged: boolean;
} {
  const records = versions.map((version, index) =>
    modeVersionRecord(path, index + 1, version),
  );
  records.forEach((next, index) => {
    const expected =
      index === 0 ? baseline?.digest : versions[index - 1]?.digest;
    checkLink(path, index + 1, next.priorDigest, expected ?? null);
  });
  records.forEach((next, index) => {
    const previous = index === 0 ? baseline?.record : records[index - 1];
    checkModeTransition(path, index + 1, previous, next);
  });
  return {
    records,
    latest: records.at(-1) ?? baseline?.record ?? null,
    digest: versions.at(-1)?.digest ?? baseline?.digest ?? null,
    everManaged:
      (baseline?.everManaged ?? false) ||
      records.some((record) => record.mode === "managed"),
  };
}

/**
 * Verifies post-baseline versions of `org-default.json` against `baseline`
 * (null when verifying from root) and returns the active declaration and digest.
 */
export function verifyDeclarationHistoryFrom(
  baseline: DeclarationBaseline | null,
  versions: readonly Version[],
): { latest: OrgDefault | null; digest: string | null } {
  const declarations = versions.map((version, index) => {
    const parsed = parseOrgDefault(version.text);
    if (!parsed.ok)
      refuse(
        `namespace-declaration-invalid: version ${index + 1} of ${ORG_DEFAULT_PATH} ${parsed.problem}`,
      );
    return parsed.value;
  });
  declarations.forEach((next, index) => {
    const expected =
      index === 0 ? baseline?.digest : versions[index - 1]?.digest;
    checkLink(ORG_DEFAULT_PATH, index + 1, next.priorDigest, expected ?? null);
  });
  declarations.forEach((next, index) => {
    const previous = index === 0 ? baseline?.record : declarations[index - 1];
    if (previous !== undefined && next.updatedAtMs < previous.updatedAtMs)
      refuse(
        `history-disputed: version ${index + 1} of ${ORG_DEFAULT_PATH} moves the update time back`,
      );
  });
  return {
    latest: declarations.at(-1) ?? baseline?.record ?? null,
    digest: versions.at(-1)?.digest ?? baseline?.digest ?? null,
  };
}

/** Whether `head` descends from `target`, using `chain` first and `store.isAncestor` when bounded by a checkpoint. */
export async function descendsFrom(
  pass: Pass,
  target: string,
  chain: readonly string[],
  checkpointAtCommit: string | null,
): Promise<boolean> {
  if (chain.includes(target)) return true;
  if (checkpointAtCommit === null) return false;
  return read(
    pass,
    `checking whether ${checkpointAtCommit} descends from ${target}`,
    () => pass.store.isAncestor(target, checkpointAtCommit),
    isBoolean,
    "history-unreadable",
  );
}

/** One pass's continuity check and commit-recording handle. */
export interface ContinuityPass {
  verify(
    pass: Pass,
    head: string,
    chain: readonly string[],
    checkpointAtCommit: string | null,
  ): Promise<void>;
  record(
    pass: Pass,
    head: string,
    chain: readonly string[],
    checkpointAtCommit: string | null,
  ): Promise<void>;
}

/**
 * The head this reader verified last. A pass holds its own head against the
 * one known when it started: the new head must descend from it (through the
 * walked segment or via `isAncestor` before a checkpoint), or the branch was
 * rewritten (reset to an ancestor included). A slower pass that read an older
 * head never moves the record back.
 */
export class Continuity {
  #head: string | null = null;

  /** The check and record handle for a pass starting now. */
  begin(): ContinuityPass {
    const known = this.#head;
    let verified = false;
    return {
      verify: async (pass, head, chain, checkpointAtCommit) => {
        if (known !== null) {
          const ok = await descendsFrom(pass, known, chain, checkpointAtCommit);
          if (!ok)
            refuse(
              `history-rewritten: the registry head ${head} does not descend from ${known}, which this reader verified before`,
            );
        }
        verified = true;
      },
      record: async (pass, head, chain, checkpointAtCommit) => {
        if (!verified) return;
        while (true) {
          const current = this.#head;
          if (current === head) return;
          if (current === null || current === known) {
            this.#head = head;
            return;
          }
          if (!(await descendsFrom(pass, current, chain, checkpointAtCommit)))
            return;
          if (this.#head === current) {
            this.#head = head;
            return;
          }
        }
      },
    };
  }
}
