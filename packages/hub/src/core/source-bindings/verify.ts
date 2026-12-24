// Scope: one verification of one subject (`OP-ID-11` `mode.verify`): check
// the registry's protection, read its head and latest signed checkpoint (if
// any), verify checkpoint authority and continuity, walk only the commits
// since that checkpoint (or from root when none exists), and turn the
// subject's record and namespace declaration into a verified binding or a
// refusal. Nothing is cached: every call reads again.
import type { UnmanagedProof, VerifiedBinding } from "./binding.ts";
import {
  type Checkpoint,
  type CheckpointSubjectEntry,
  parseCheckpoint,
  verifyCheckpointAuthority,
  verifyCheckpointProgression,
} from "./checkpoint.ts";
import {
  readCheckpointFile,
  readCheckpointDocument,
  verifyCheckpointPartsAt,
} from "./checkpoint-files.ts";
import { sha256Hex } from "./digest.ts";
import type { GitRefStore } from "./git-ref-store.ts";
import {
  type Continuity,
  type ContinuityPass,
  type DeclarationBaseline,
  firstParentSegment,
  type ModeBaseline,
  verifyDeclarationHistoryFrom,
  verifyModeHistoryFrom,
  versionsOf,
} from "./history.ts";
import {
  type ModeRecord,
  serializeModeRecord,
  serializeOrgDefault,
} from "./mode-record.ts";
import {
  isBoolean,
  isCommit,
  isOidOrNull,
  isProtection,
  isTextOrNull,
  type Pass,
  read,
  startPass,
} from "./reader.ts";
import {
  authorityUnverified,
  isRefusal,
  type Refusal,
  refuse,
  settle,
} from "./refusals.ts";
import {
  coverageProblem,
  locationProblem,
  type RegistryLocation,
} from "./registry-location.ts";
import { type CheckpointPublicKey, checkpointKeysProblem } from "./signing.ts";
import {
  CHECKPOINT_PATH,
  ORG_DEFAULT_PATH,
  type RepositorySubject,
  registryPath,
  type SourceSubject,
  subjectKey,
  subjectProblem,
} from "./subjects.ts";

/** The registry one service reads, with its clock, deadline, authority keys and memory of the last verified head. */
export interface Registry {
  store: GitRefStore;
  location: RegistryLocation;
  nowMs: () => number;
  deadlineMs: number;
  readDeadlineMs: number;
  checkpointKeys: readonly CheckpointPublicKey[];
  continuity: Continuity;
}

/** A verified checkpoint loaded from the branch head. */
export interface LoadedCheckpoint {
  checkpoint: Checkpoint;
  digest: string;
  commitOid: string;
  /** The immediately preceding checkpoint verified by `verifyPriorLink`, or `null` on sequence 1. */
  prior: Checkpoint | null;
}

/** The verified branch head and the bounded segment to walk. */
export interface LoadedHead {
  head: string;
  /** Oldest-first commit chain: `[root, ..., head]` without a checkpoint, or `[atCommit, checkpointCommit, ..., head]` with one. */
  chain: readonly string[];
  /** Commits to walk for file changes (`[checkpointCommit, ..., head]` when checkpointed, else full `chain`). */
  walkCommits: readonly string[];
  checkpoint: LoadedCheckpoint | null;
}

/** Verified registry history and the binding it proves, if any. */
export interface SubjectState {
  subject: SourceSubject;
  binding: VerifiedBinding | null;
  path: string;
  head: string;
  chain: readonly string[];
  checkpoint: LoadedCheckpoint | null;
  latest: ModeRecord | null;
  /** Each version of the record this pass verified, oldest first: all of them,
   * or from the latest checkpoint on. */
  versions: readonly ModeRecord[];
  /** The digest of the record's latest version, null when it never existed. */
  recordDigest: string | null;
  /** The digest of the declaration's latest version, null when there is none. */
  declarationDigest: string | null;
  neverEnrolled: boolean;
}

export function newPass(
  registry: Registry,
  deadlineMs?: number,
  signal?: AbortSignal,
): Pass {
  const total = deadlineMs ?? registry.deadlineMs;
  const perRead = Math.min(registry.readDeadlineMs, total);
  return startPass(
    registry.store,
    registry.location.branch,
    registry.nowMs,
    total,
    perRead,
    signal,
  );
}

/** Why the registry location or configured checkpoint authority keys are invalid, or null when they are valid. */
function registryConfigProblem(registry: Registry): string | null {
  const locationIssue = locationProblem(registry.location);
  if (locationIssue !== null)
    return `registry-location-invalid: ${locationIssue}`;
  const keysIssue = checkpointKeysProblem(registry.checkpointKeys);
  return keysIssue === null ? null : `checkpoint-keys-invalid: ${keysIssue}`;
}

/** Checks that the registry location and configured checkpoint authority keys are valid. */
export function checkRegistryConfig(registry: Registry): void {
  const problem = registryConfigProblem(registry);
  if (problem !== null) refuse(problem);
}

function scopeProblem(
  registry: Registry,
  subject: SourceSubject,
): string | null {
  const subjectIssue = subjectProblem(subject);
  if (subjectIssue !== null) return `invalid-subject: ${subjectIssue}`;
  const configIssue = registryConfigProblem(registry);
  if (configIssue !== null) return configIssue;
  const outside = coverageProblem(registry.location, subject);
  return outside === null ? null : `outside-registry: ${outside}`;
}

function checkScope(registry: Registry, subject: SourceSubject): void {
  const problem = scopeProblem(registry, subject);
  if (problem !== null) refuse(problem);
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

/** Verifies the `priorCheckpoint` link against `prevText` stored at `checkpoint.atCommit`. */
async function verifyPriorLink(
  registry: Registry,
  pass: Pass,
  checkpoint: Checkpoint,
  prevText: string | null,
): Promise<Checkpoint | null> {
  if (prevText === null) {
    if (checkpoint.priorCheckpoint !== null)
      refuse(
        `checkpoint-disputed: checkpoint ${checkpoint.sequence} links a prior checkpoint, yet ${CHECKPOINT_PATH} was absent at ${checkpoint.atCommit}`,
      );
    return null;
  }
  if (checkpoint.priorCheckpoint === null)
    refuse(
      `checkpoint-disputed: checkpoint ${checkpoint.sequence} omits its prior checkpoint, yet ${CHECKPOINT_PATH} existed at ${checkpoint.atCommit}`,
    );
  if ((await sha256Hex(prevText)) !== checkpoint.priorCheckpoint.digest)
    refuse(
      `checkpoint-disputed: checkpoint ${checkpoint.sequence} priorCheckpoint digest disagrees with ${CHECKPOINT_PATH} at ${checkpoint.atCommit}`,
    );
  const priorDocument = await readCheckpointDocument(
    pass,
    checkpoint.atCommit,
    prevText,
  );
  const priorParsed = parseCheckpoint(priorDocument.text);
  if (!priorParsed.ok)
    refuse(
      `checkpoint-corrupt: prior ${CHECKPOINT_PATH} at ${checkpoint.atCommit} ${priorParsed.problem}`,
    );
  const prior = priorParsed.value;
  await verifyCheckpointDeclaration(prior);
  verifyCheckpointProgression(
    prior,
    checkpoint.priorCheckpoint.commitOid,
    checkpoint,
  );
  const priorCommitOid = checkpoint.priorCheckpoint.commitOid;
  const priorCommit = await read(
    pass,
    `reading prior checkpoint commit ${priorCommitOid}`,
    () => pass.store.readCommit(priorCommitOid),
    isCommit,
    "history-unreadable",
  );
  if (
    priorCommit.parents.length !== 1 ||
    priorCommit.parents[0] !== prior.atCommit
  )
    refuse(
      `checkpoint-disputed: prior checkpoint commit ${priorCommitOid} does not have ${prior.atCommit} as its sole parent`,
    );
  const textAtPriorCommit = await readCheckpointFile(pass, priorCommitOid);
  if (textAtPriorCommit !== prevText)
    refuse(
      `checkpoint-disputed: ${CHECKPOINT_PATH} at prior commit ${priorCommitOid} disagrees with ${checkpoint.atCommit}`,
    );
  if (priorCommitOid !== checkpoint.atCommit) {
    await verifyCheckpointPartsAt(pass, priorCommitOid, priorDocument.parts);
    const descends = await read(
      pass,
      `checking whether ${checkpoint.atCommit} descends from prior checkpoint ${priorCommitOid}`,
      () => pass.store.isAncestor(priorCommitOid, checkpoint.atCommit),
      isBoolean,
      "history-unreadable",
    );
    if (!descends)
      refuse(
        `checkpoint-disputed: ${checkpoint.atCommit} does not descend from prior checkpoint commit ${priorCommitOid}`,
      );
  }
  if (
    registry.checkpointKeys.some((key) => key.keyId === prior.authority.keyId)
  )
    await verifyCheckpointAuthority(
      prior,
      registry.location,
      registry.checkpointKeys,
    );
  return prior;
}

async function verifyNoDeletedCheckpoint(
  pass: Pass,
  chain: readonly string[],
): Promise<void> {
  for (const oid of chain.slice(0, -1)) {
    const earlier = await readCheckpointFile(pass, oid);
    if (earlier !== null)
      refuse(
        `history-disputed: ${CHECKPOINT_PATH} was deleted after commit ${oid}`,
      );
  }
}

export async function verifyCheckpointDeclaration(
  checkpoint: Checkpoint,
): Promise<void> {
  if (checkpoint.declaration === null) return;
  const expectedDeclDigest = await sha256Hex(
    serializeOrgDefault(checkpoint.declaration.record),
  );
  if (expectedDeclDigest !== checkpoint.declaration.digest)
    refuse(
      `checkpoint-corrupt: checkpoint ${checkpoint.sequence} has a mismatched declaration digest`,
    );
  for (const [subjectPath, entry] of Object.entries(checkpoint.subjects)) {
    if (subjectPath.startsWith("repos/") && entry.everManaged)
      refuse(
        `namespace-declaration-contradicted: ${ORG_DEFAULT_PATH} declares the namespace never enrolled, yet ${subjectPath} was managed`,
      );
  }
}

async function verifyCheckpointCommitShape(
  pass: Pass,
  checkpoint: Checkpoint,
): Promise<void> {
  const root = await read(
    pass,
    `reading root commit ${checkpoint.rootCommit}`,
    () => pass.store.readCommit(checkpoint.rootCommit),
    isCommit,
    "history-unreadable",
  );
  if (root.parents.length !== 0)
    refuse(
      `checkpoint-disputed: checkpoint ${checkpoint.sequence} rootCommit ${checkpoint.rootCommit} has parents`,
    );
  if (checkpoint.commitHeight === 1) return;
  const atCommitObj = await read(
    pass,
    `reading checkpoint target commit ${checkpoint.atCommit}`,
    () => pass.store.readCommit(checkpoint.atCommit),
    isCommit,
    "history-unreadable",
  );
  if (atCommitObj.parents.length !== 1)
    refuse(
      `checkpoint-disputed: checkpoint ${checkpoint.sequence} target commit ${checkpoint.atCommit} must have exactly one parent`,
    );
  if (
    checkpoint.commitHeight === 2 &&
    atCommitObj.parents[0] !== checkpoint.rootCommit
  )
    refuse(
      `checkpoint-disputed: checkpoint ${checkpoint.sequence} claims commitHeight 2, yet ${checkpoint.atCommit}'s parent is not rootCommit ${checkpoint.rootCommit}`,
    );
  if (
    checkpoint.commitHeight > 2 &&
    atCommitObj.parents[0] === checkpoint.rootCommit
  )
    refuse(
      `checkpoint-disputed: checkpoint ${checkpoint.sequence} claims commitHeight ${checkpoint.commitHeight}, yet ${checkpoint.atCommit} is a direct child of rootCommit ${checkpoint.rootCommit}`,
    );
  if (checkpoint.priorCheckpoint === null && checkpoint.commitHeight > 2) {
    const descends = await read(
      pass,
      `checking whether ${checkpoint.atCommit} descends linearly from rootCommit ${checkpoint.rootCommit}`,
      () => pass.store.isAncestor(checkpoint.rootCommit, checkpoint.atCommit),
      isBoolean,
      "history-unreadable",
    );
    if (!descends)
      refuse(
        `checkpoint-disputed: checkpoint ${checkpoint.sequence} target commit ${checkpoint.atCommit} does not descend linearly from rootCommit ${checkpoint.rootCommit}`,
      );
  }
}

async function verifyCheckpointAlongWalk(
  pass: Pass,
  checkpoint: Checkpoint,
  checkpointText: string,
  parts: readonly string[],
  walkCommits: readonly string[],
  head: string,
): Promise<string | null> {
  const prevText = await readCheckpointFile(pass, checkpoint.atCommit);
  if (prevText === checkpointText)
    refuse(
      `checkpoint-disputed: ${CHECKPOINT_PATH} already matched head at ${checkpoint.atCommit}`,
    );
  for (const oid of walkCommits.slice(0, -1)) {
    const atOid = await readCheckpointFile(pass, oid);
    if (atOid === null)
      refuse(
        `history-disputed: ${CHECKPOINT_PATH} was deleted or absent at commit ${oid}`,
      );
    if (atOid !== checkpointText)
      refuse(
        `checkpoint-disputed: ${CHECKPOINT_PATH} at commit ${oid} disagrees with head ${head}`,
      );
    await verifyCheckpointPartsAt(pass, oid, parts);
  }
  return prevText;
}

/**
 * Loads the protected head and verifies either the latest checkpoint and the
 * bounded segment after it, or the full uncheckpointed chain to root.
 */
export async function loadVerifiedHead(
  registry: Registry,
  pass: Pass,
): Promise<LoadedHead> {
  const head = await protectedHead(pass);
  const checkpointText = await readCheckpointFile(pass, head);
  if (checkpointText === null) {
    const chain = await firstParentSegment(pass, head, null);
    await verifyNoDeletedCheckpoint(pass, chain);
    return { head, chain, walkCommits: chain, checkpoint: null };
  }

  const document = await readCheckpointDocument(pass, head, checkpointText);
  const parsed = parseCheckpoint(document.text);
  if (!parsed.ok)
    refuse(
      `checkpoint-corrupt: ${CHECKPOINT_PATH} at ${head} ${parsed.problem}`,
    );
  const checkpoint = parsed.value;
  await verifyCheckpointAuthority(
    checkpoint,
    registry.location,
    registry.checkpointKeys,
  );
  await verifyCheckpointDeclaration(checkpoint);

  const chain = await firstParentSegment(pass, head, checkpoint.atCommit);
  if (chain.length < 2)
    refuse(
      `checkpoint-disputed: checkpoint ${checkpoint.sequence} at ${head} names its own commit as atCommit`,
    );
  const checkpointCommit = chain[1] as string;
  const walkCommits = chain.slice(1);

  await verifyCheckpointCommitShape(pass, checkpoint);
  const prevText = await verifyCheckpointAlongWalk(
    pass,
    checkpoint,
    checkpointText,
    document.parts,
    walkCommits,
    head,
  );
  const prior = await verifyPriorLink(registry, pass, checkpoint, prevText);

  return {
    head,
    chain,
    walkCommits,
    checkpoint: {
      checkpoint,
      digest: await sha256Hex(checkpointText),
      commitOid: checkpointCommit,
      prior,
    },
  };
}

async function verifyPriorSubjectDigest(
  prior: Checkpoint | null,
  path: string,
): Promise<void> {
  if (prior === null || !Object.hasOwn(prior.subjects, path)) return;
  const priorEntry = prior.subjects[path] as CheckpointSubjectEntry;
  if (
    (await sha256Hex(serializeModeRecord(priorEntry.record))) !==
    priorEntry.digest
  )
    refuse(
      `checkpoint-corrupt: prior checkpoint ${prior.sequence} has a mismatched digest for ${path}`,
    );
}

/** Verifies `path` at `checkpoint.atCommit` matches `checkpoint.subjects[path]` and returns its baseline. */
export async function baselineForSubject(
  pass: Pass,
  loaded: LoadedCheckpoint | null,
  path: string,
  preRead?: string | null,
): Promise<ModeBaseline | null> {
  if (loaded === null) return null;
  await verifyPriorSubjectDigest(loaded.prior, path);
  const cp = loaded.checkpoint;
  const actual =
    preRead === undefined
      ? await read(
          pass,
          `reading ${path} at ${cp.atCommit}`,
          () => pass.store.readFile(cp.atCommit, path),
          isTextOrNull,
          "history-unreadable",
        )
      : preRead;
  const entry = Object.hasOwn(cp.subjects, path)
    ? cp.subjects[path]
    : undefined;
  if (entry === undefined) {
    if (actual !== null)
      refuse(
        `checkpoint-disputed: checkpoint ${cp.sequence} omits ${path}, which exists at ${cp.atCommit}`,
      );
    return null;
  }
  const expectedText = serializeModeRecord(entry.record);
  if (actual !== expectedText)
    refuse(
      `checkpoint-disputed: checkpoint ${cp.sequence} disagrees with ${path} at ${cp.atCommit}`,
    );
  if ((await sha256Hex(expectedText)) !== entry.digest)
    refuse(
      `checkpoint-corrupt: checkpoint ${cp.sequence} has a mismatched digest for ${path}`,
    );
  return {
    text: expectedText,
    digest: entry.digest,
    record: entry.record,
    everManaged: entry.everManaged,
  };
}

/** Verifies `org-default.json` at `checkpoint.atCommit` matches `checkpoint.declaration` and returns its baseline. */
export async function baselineForDeclaration(
  pass: Pass,
  loaded: LoadedCheckpoint | null,
): Promise<DeclarationBaseline | null> {
  if (loaded === null) return null;
  const cp = loaded.checkpoint;
  const actual = await read(
    pass,
    `reading ${ORG_DEFAULT_PATH} at ${cp.atCommit}`,
    () => pass.store.readFile(cp.atCommit, ORG_DEFAULT_PATH),
    isTextOrNull,
    "history-unreadable",
  );
  if (cp.declaration === null) {
    if (actual !== null)
      refuse(
        `checkpoint-disputed: checkpoint ${cp.sequence} omits ${ORG_DEFAULT_PATH}, which exists at ${cp.atCommit}`,
      );
    return null;
  }
  const expectedText = serializeOrgDefault(cp.declaration.record);
  if (actual !== expectedText)
    refuse(
      `checkpoint-disputed: checkpoint ${cp.sequence} disagrees with ${ORG_DEFAULT_PATH} at ${cp.atCommit}`,
    );
  return {
    text: expectedText,
    digest: cp.declaration.digest,
    record: cp.declaration.record,
  };
}

/** Whether the forge can rule out a transfer. Evidence of a transfer refuses even enrollment reads. */
async function canProveNoTransfer(
  pass: Pass,
  subject: RepositorySubject,
): Promise<boolean> {
  const transferred = await read(
    pass,
    `checking whether repository ${subject.repoId} transferred between namespaces`,
    () => pass.store.repositoryTransferred(subject),
    (value): value is boolean | null => value === null || isBoolean(value),
    "history-unreadable",
  );
  if (transferred)
    refuse(
      `transfer-history-unverified: repository ${subject.repoId} moved between namespaces, so its absence in this registry proves nothing`,
    );
  return transferred === false;
}

/** The binding the subject's records and the namespace declaration prove. */
async function bindingOf(
  pass: Pass,
  subject: SourceSubject,
  latest: ModeRecord | null,
  everManaged: boolean,
  declared: boolean,
  facts: { head: string; verifiedAtMs: number },
): Promise<VerifiedBinding | null> {
  if (declared && subject.kind === "repository" && everManaged)
    refuse(
      `namespace-declaration-contradicted: ${ORG_DEFAULT_PATH} declares the namespace never enrolled, yet this repository was managed`,
    );
  if (latest?.mode === "managed")
    return {
      subject,
      mode: "managed",
      pinnedInstanceId: latest.pinnedInstanceId as string,
      authorityGeneration: latest.authorityGeneration,
      ...(latest.trackerBinding === undefined
        ? {}
        : { trackerBinding: latest.trackerBinding }),
      record: latest,
      ...facts,
    };
  const unmanaged = (proof: UnmanagedProof): VerifiedBinding => ({
    subject,
    mode: "unmanaged",
    proof,
    authorityGeneration: latest?.authorityGeneration ?? 0,
    ...(latest ? { record: latest } : {}),
    ...facts,
  });
  if (latest !== null) return unmanaged("explicit-record");
  if (subject.kind === "tracker" || !(await canProveNoTransfer(pass, subject)))
    return null;
  if (!declared) return unmanaged("verified-absence");
  return unmanaged("namespace-never-enrolled");
}

/** Verifies a subject's history from a head already loaded and verified for this registry. */
async function readSubjectStateAtHead(
  pass: Pass,
  loaded: LoadedHead,
  continuity: ContinuityPass,
  subject: SourceSubject,
): Promise<SubjectState> {
  const atCommit = loaded.checkpoint?.checkpoint.atCommit ?? null;
  const path = await registryPath(subject);
  const modeBaseline = await baselineForSubject(pass, loaded.checkpoint, path);
  const recordVersions = await versionsOf(
    pass,
    loaded.walkCommits,
    path,
    modeBaseline?.text ?? null,
  );
  const modeHistory = verifyModeHistoryFrom(path, modeBaseline, recordVersions);
  if (
    subject.kind === "repository" &&
    (modeBaseline?.record.trackerBinding !== undefined ||
      modeHistory.records.some((r) => r.trackerBinding !== undefined))
  )
    refuse(
      `history-disputed: repository record ${path} carries a trackerBinding`,
    );

  const declBaseline = await baselineForDeclaration(pass, loaded.checkpoint);
  const declarationVersions = await versionsOf(
    pass,
    loaded.walkCommits,
    ORG_DEFAULT_PATH,
    declBaseline?.text ?? null,
  );
  const declaration = verifyDeclarationHistoryFrom(
    declBaseline,
    declarationVersions,
  );
  if (
    declaration.latest !== null &&
    loaded.checkpoint !== null &&
    loaded.checkpoint.checkpoint.declaration === null
  ) {
    for (const [subjectPath, entry] of Object.entries(
      loaded.checkpoint.checkpoint.subjects,
    )) {
      if (subjectPath.startsWith("repos/") && entry.everManaged)
        refuse(
          `namespace-declaration-contradicted: ${ORG_DEFAULT_PATH} declares the namespace never enrolled, yet ${subjectPath} was managed`,
        );
    }
  }

  const binding = await bindingOf(
    pass,
    subject,
    modeHistory.latest,
    modeHistory.everManaged,
    declaration.latest !== null,
    { head: loaded.head, verifiedAtMs: pass.startedAtMs },
  );
  await continuity.record(pass, loaded.head, loaded.chain, atCommit);
  return {
    subject,
    binding,
    path,
    head: loaded.head,
    chain: loaded.chain,
    checkpoint: loaded.checkpoint,
    latest: modeHistory.latest,
    versions: [
      ...(modeBaseline ? [modeBaseline.record] : []),
      ...modeHistory.records,
    ],
    recordDigest: modeHistory.digest,
    declarationDigest: declaration.digest,
    neverEnrolled: declaration.latest !== null,
  };
}

/** Verifies `subject` from the latest signed checkpoint (or root) to head, or throws its refusal. */
export async function readSubjectState(
  registry: Registry,
  subject: SourceSubject,
  signal?: AbortSignal,
): Promise<SubjectState> {
  checkScope(registry, subject);
  const continuity = registry.continuity.begin();
  const pass = newPass(registry, undefined, signal);
  const loaded = await loadVerifiedHead(registry, pass);
  const atCommit = loaded.checkpoint?.checkpoint.atCommit ?? null;
  await continuity.verify(pass, loaded.head, loaded.chain, atCommit);
  return readSubjectStateAtHead(pass, loaded, continuity, subject);
}

/**
 * Verifies several subjects of one registry in one pass: the protection, head
 * and checkpoint are read and verified once, then each subject's history is
 * read concurrently. A registry-level refusal is returned for every subject;
 * a subject's own refusal stays its own. Results keep the input's order, and
 * a repeated subject is verified once.
 */
export async function verifySubjects(
  registry: Registry,
  subjects: readonly SourceSubject[],
  signal?: AbortSignal,
): Promise<readonly (VerifiedBinding | Refusal)[]> {
  const results = new Array<VerifiedBinding | Refusal>(subjects.length);
  const unique = new Map<string, { subject: SourceSubject; at: number[] }>();
  for (const [index, subject] of subjects.entries()) {
    const problem = scopeProblem(registry, subject);
    if (problem !== null) {
      results[index] = authorityUnverified(problem);
      continue;
    }
    const key = subjectKey(subject);
    const seen = unique.get(key);
    if (seen === undefined) unique.set(key, { subject, at: [index] });
    else seen.at.push(index);
  }
  if (unique.size === 0) return results;
  const continuity = registry.continuity.begin();
  const pass = newPass(registry, undefined, signal);
  const shared = await settle(async () => {
    const loaded = await loadVerifiedHead(registry, pass);
    await continuity.verify(
      pass,
      loaded.head,
      loaded.chain,
      loaded.checkpoint?.checkpoint.atCommit ?? null,
    );
    return loaded;
  });
  if (isRefusal(shared)) {
    for (const { at } of unique.values())
      for (const index of at) results[index] = shared;
    return results;
  }
  await Promise.all(
    [...unique.values()].map(async ({ subject, at }) => {
      const result = await settle(async () =>
        requireBinding(
          await readSubjectStateAtHead(pass, shared, continuity, subject),
        ),
      );
      for (const index of at) results[index] = result;
    }),
  );
  return results;
}

/** An empty history needs further evidence before it proves a binding. */
export function requireBinding(state: SubjectState): VerifiedBinding {
  if (state.binding !== null) return state.binding;
  const { subject } = state;
  if (subject.kind === "repository")
    refuse(
      `transfer-history-unverified: the forge cannot prove whether repository ${subject.repoId} transferred; an explicit record is required`,
    );
  return refuse(
    `tracker-unproven: tracker namespace ${subject.trackerNamespace} needs an explicit record; another registry's silence cannot prove it unmanaged`,
  );
}
