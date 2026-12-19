// Scope: the whole history of one registry file, read on every verification:
// the first-parent chain from the branch head to its root, each distinct
// version of the file along it, and the rules that make that history
// append-only. Anything unreadable, deleted, unlinked or going backwards
// fails closed.
import { sha256Hex } from "./digest.ts";
import {
  type ModeRecord,
  type OrgDefault,
  parseModeRecord,
  parseOrgDefault,
} from "./mode-record.ts";
import { isCommit, isTextOrNull, type Pass, read } from "./reader.ts";
import { refuse } from "./refusals.ts";
import { ORG_DEFAULT_PATH } from "./subjects.ts";

/** A bound for an adapter whose chain never reaches a root. */
const MAX_CHAIN_COMMITS = 10_000;

export interface Version {
  text: string;
  digest: string;
}

/** The first-parent chain from `head` back to its root, oldest first. */
export async function firstParentChain(
  pass: Pass,
  head: string,
): Promise<string[]> {
  const chain: string[] = [];
  const seen = new Set<string>();
  let oid: string | undefined = head;
  while (oid !== undefined) {
    if (seen.has(oid) || chain.length >= MAX_CHAIN_COMMITS)
      refuse(
        `history-unreadable: the chain from ${head} does not reach a root within ${MAX_CHAIN_COMMITS} distinct commits`,
      );
    seen.add(oid);
    chain.push(oid);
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
  return chain.reverse();
}

/** Each distinct version of `path` along `chain`, oldest first; a deletion is disputed. */
export async function versionsOf(
  pass: Pass,
  chain: readonly string[],
  path: string,
): Promise<Version[]> {
  const versions: Version[] = [];
  let current: string | null = null;
  for (const oid of chain) {
    const text = await read(
      pass,
      `reading ${path} at ${oid}`,
      () => pass.store.readFile(oid, path),
      isTextOrNull,
      "history-unreadable",
    );
    if (text === current) continue;
    if (text === null)
      refuse(`history-disputed: ${path} was deleted at commit ${oid}`);
    versions.push({ text, digest: await sha256Hex(text) });
    current = text;
  }
  return versions;
}

/** Each version must carry the digest of the one before it, and the first none. */
function checkLinks(
  path: string,
  versions: readonly Version[],
  priorDigests: readonly (string | null)[],
): void {
  priorDigests.forEach((prior, index) => {
    const expected = index === 0 ? null : versions[index - 1]?.digest;
    if (prior !== expected)
      refuse(
        `history-disputed: version ${index + 1} of ${path} does not carry the digest of the version before it`,
      );
  });
}

interface Rule {
  problem: string;
  broken: (previous: ModeRecord, next: ModeRecord) => boolean;
}

const TRANSITION_RULES: readonly Rule[] = [
  {
    problem: "lowers the authority generation",
    broken: (previous, next) =>
      next.authorityGeneration < previous.authorityGeneration,
  },
  {
    problem:
      "changes the pinned instance or the mode without a higher generation",
    broken: (previous, next) =>
      (next.mode !== previous.mode ||
        next.pinnedInstanceId !== previous.pinnedInstanceId) &&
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
    problem: "moves the update time back",
    broken: (previous, next) => next.updatedAtMs < previous.updatedAtMs,
  },
];

/** The records of a subject's file once its whole history holds every rule, oldest first. */
export function verifyModeHistory(
  path: string,
  versions: readonly Version[],
): ModeRecord[] {
  const records = versions.map((version, index) => {
    const parsed = parseModeRecord(version.text);
    if (!parsed.ok)
      refuse(
        `record-corrupt: version ${index + 1} of ${path} ${parsed.problem}`,
      );
    return parsed.value;
  });
  checkLinks(
    path,
    versions,
    records.map((record) => record.priorDigest),
  );
  records.forEach((next, index) => {
    const previous = records[index - 1];
    const rule =
      previous === undefined
        ? undefined
        : TRANSITION_RULES.find((candidate) =>
            candidate.broken(previous, next),
          );
    if (rule !== undefined)
      refuse(
        `history-disputed: version ${index + 1} of ${path} ${rule.problem}`,
      );
  });
  return records;
}

/** The namespace declaration in force, once every version of it was a never-enrolled declaration; null when there never was one. */
export function verifyDeclarationHistory(
  versions: readonly Version[],
): OrgDefault | null {
  const declarations = versions.map((version, index) => {
    const parsed = parseOrgDefault(version.text);
    if (!parsed.ok)
      refuse(
        `namespace-declaration-invalid: version ${index + 1} of ${ORG_DEFAULT_PATH} ${parsed.problem}`,
      );
    return parsed.value;
  });
  checkLinks(
    ORG_DEFAULT_PATH,
    versions,
    declarations.map((declaration) => declaration.priorDigest),
  );
  declarations.forEach((next, index) => {
    const previous = declarations[index - 1];
    if (previous !== undefined && next.updatedAtMs < previous.updatedAtMs)
      refuse(
        `history-disputed: version ${index + 1} of ${ORG_DEFAULT_PATH} moves the update time back`,
      );
  });
  return declarations.at(-1) ?? null;
}

/**
 * The head this reader verified last. A pass holds its own head against the
 * one known when it started: the new head must descend from it, or the
 * branch was rewritten (reset to an ancestor included). A slower pass that
 * read an older head never moves the record back.
 */
export class Continuity {
  #head: string | null = null;

  /** The check for a pass starting now. */
  begin(): (head: string, chain: readonly string[]) => void {
    const known = this.#head;
    return (head, chain) => {
      if (known !== null && !chain.includes(known))
        refuse(
          `history-rewritten: the registry head ${head} does not descend from ${known}, which this reader verified before`,
        );
    };
  }

  record(head: string, chain: readonly string[]): void {
    if (this.#head === null || chain.includes(this.#head)) this.#head = head;
  }
}
