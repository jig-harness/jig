// Scope: one verification of one subject (`OP-ID-11` `mode.verify`): check
// the registry's protection, read its head, walk its whole history, and turn
// the subject's record and the namespace declaration into a verified
// binding or a refusal. Nothing is cached: every call reads again.
import type { UnmanagedProof, VerifiedBinding } from "./binding.ts";
import type { GitRefStore } from "./git-ref-store.ts";
import {
  type Continuity,
  firstParentChain,
  verifyDeclarationHistory,
  verifyModeHistory,
  versionsOf,
} from "./history.ts";
import type { ModeRecord } from "./mode-record.ts";
import {
  isOidOrNull,
  isProtection,
  type Pass,
  read,
  startPass,
} from "./reader.ts";
import {
  coverageProblem,
  locationProblem,
  type RegistryLocation,
} from "./registry-location.ts";
import { refuse } from "./refusals.ts";
import {
  ORG_DEFAULT_PATH,
  registryPath,
  type SourceSubject,
  subjectProblem,
} from "./subjects.ts";

/** The registry one service reads, with its clock, deadline and memory of the last verified head. */
export interface Registry {
  store: GitRefStore;
  location: RegistryLocation;
  nowMs: () => number;
  deadlineMs: number;
  continuity: Continuity;
}

/** A verified subject: its binding, and what a change to its record builds on. */
export interface SubjectState {
  binding: VerifiedBinding;
  path: string;
  head: string;
  chain: readonly string[];
  latest: ModeRecord | null;
  /** The digest of the record's latest version, null when it never existed. */
  recordDigest: string | null;
  /** The digest of the declaration's latest version, null when there is none. */
  declarationDigest: string | null;
  neverEnrolled: boolean;
}

export function newPass(registry: Registry): Pass {
  return startPass(
    registry.store,
    registry.location.branch,
    registry.nowMs,
    registry.deadlineMs,
  );
}

function checkScope(registry: Registry, subject: SourceSubject): void {
  const subjectIssue = subjectProblem(subject);
  if (subjectIssue !== null) refuse(`invalid-subject: ${subjectIssue}`);
  const locationIssue = locationProblem(registry.location);
  if (locationIssue !== null)
    refuse(`registry-location-invalid: ${locationIssue}`);
  const outside = coverageProblem(registry.location, subject);
  if (outside !== null) refuse(`outside-registry: ${outside}`);
}

/** The registry branch's head, once its protection makes it append-only. */
async function protectedHead(pass: Pass): Promise<string> {
  const what = `branch ${pass.branch}`;
  const protection = await read(
    pass,
    `reading the protection of ${what}`,
    () => pass.store.protection(pass.branch),
    isProtection,
  );
  if (!protection.nonFastForwardBlocked || !protection.deletionBlocked)
    refuse(
      `registry-unprotected: ${what} must block both non-fast-forward updates and deletion`,
    );
  const head = await read(
    pass,
    `reading ${what}`,
    () => pass.store.readRef(pass.branch),
    isOidOrNull,
  );
  if (head === null)
    refuse(
      `registry-branch-missing: ${what} does not exist, which proves nothing`,
    );
  return head;
}

/** The binding the subject's records and the namespace declaration prove. */
function bindingOf(
  subject: SourceSubject,
  records: readonly ModeRecord[],
  declared: boolean,
  facts: { head: string; verifiedAtMs: number },
): VerifiedBinding {
  const latest = records.at(-1);
  if (
    declared &&
    subject.kind === "repository" &&
    records.some((record) => record.mode === "managed")
  )
    refuse(
      `namespace-declaration-contradicted: ${ORG_DEFAULT_PATH} declares the namespace never enrolled, yet this repository was managed`,
    );
  if (latest?.mode === "managed")
    return {
      subject,
      mode: "managed",
      pinnedInstanceId: latest.pinnedInstanceId as string,
      authorityGeneration: latest.authorityGeneration,
      ...facts,
    };
  const unmanaged = (proof: UnmanagedProof): VerifiedBinding => ({
    subject,
    mode: "unmanaged",
    proof,
    authorityGeneration: latest?.authorityGeneration ?? 0,
    ...facts,
  });
  if (latest !== undefined) return unmanaged("explicit-record");
  if (!declared) return unmanaged("verified-absence");
  if (subject.kind === "repository")
    return unmanaged("namespace-never-enrolled");
  return refuse(
    `tracker-unproven: ${ORG_DEFAULT_PATH} covers repositories only, so a tracker namespace needs its own record`,
  );
}

/** Verifies `subject` against the whole registry history, or throws its refusal. */
export async function readSubject(
  registry: Registry,
  subject: SourceSubject,
): Promise<SubjectState> {
  checkScope(registry, subject);
  const descends = registry.continuity.begin();
  const pass = newPass(registry);
  const head = await protectedHead(pass);
  const chain = await firstParentChain(pass, head);
  descends(head, chain);
  const path = await registryPath(subject);
  const recordVersions = await versionsOf(pass, chain, path);
  const records = verifyModeHistory(path, recordVersions);
  const declarationVersions = await versionsOf(pass, chain, ORG_DEFAULT_PATH);
  const declared = verifyDeclarationHistory(declarationVersions) !== null;
  const binding = bindingOf(subject, records, declared, {
    head,
    verifiedAtMs: registry.nowMs(),
  });
  registry.continuity.record(head, chain);
  return {
    binding,
    path,
    head,
    chain,
    latest: records.at(-1) ?? null,
    recordDigest: recordVersions.at(-1)?.digest ?? null,
    declarationDigest: declarationVersions.at(-1)?.digest ?? null,
    neverEnrolled: declared,
  };
}
