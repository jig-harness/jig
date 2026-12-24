// Scope: writing a signed registry checkpoint (`checkpoint.json`): verifies
// every subject and `org-default.json` from the previous checkpoint (or root)
// to head, checks authority and time monotonicity, signs the canonical
// payload through the caller's signer, verifies the signature before
// committing, swaps the branch conditionally, and settles by reading back.
import { MAX_SWAPS, swapFiles } from "./changes.ts";
import {
  byCodeUnit,
  type Checkpoint,
  type CheckpointInput,
  type CheckpointPayload,
  type CheckpointSubjectEntry,
  checkpointSigningBytes,
  isSubjectPath,
  parseCheckpoint,
  serializeCheckpoint,
  type VerifiedCheckpoint,
  verifyCheckpointProgression,
} from "./checkpoint.ts";
import {
  checkpointFiles,
  readCheckpointFile,
  readCheckpointDocument,
} from "./checkpoint-files.ts";
import { sha256Hex } from "./digest.ts";
import {
  descendsFrom,
  type ModeBaseline,
  verifyDeclarationHistoryFrom,
  verifyModeHistoryFrom,
  verifyModeVersion,
  versionsOf,
} from "./history.ts";
import { isCount, type OrgDefault } from "./mode-record.ts";
import {
  checkStopped,
  isPathList,
  isTextOrNull,
  type Pass,
  read,
} from "./reader.ts";
import { messageOf, refuse } from "./refusals.ts";
import {
  ED25519_SIGNATURE_BYTES,
  encodeBase64Url,
  verifyEd25519Signature,
} from "./signing.ts";
import { CHECKPOINT_PATH, idProblem, ORG_DEFAULT_PATH } from "./subjects.ts";
import {
  baselineForDeclaration,
  baselineForSubject,
  checkRegistryConfig,
  type LoadedHead,
  loadVerifiedHead,
  newPass,
  type Registry,
  verifyCheckpointDeclaration,
} from "./verify.ts";

function isManagedRecordDir(path: string): boolean {
  return path.startsWith("repos/") || path.startsWith("trackers/");
}

async function listValidSubjectFiles(
  pass: Pass,
  oid: string,
): Promise<string[]> {
  const files = await read(
    pass,
    `listing files at ${oid}`,
    () => pass.store.listFiles(oid),
    isPathList,
    "history-unreadable",
  );
  const subjects: string[] = [];
  for (const file of files) {
    if (!isManagedRecordDir(file)) continue;
    if (!isSubjectPath(file))
      refuse(
        `record-corrupt: ${file} at commit ${oid} is not a valid subject record path`,
      );
    subjects.push(file);
  }
  return subjects;
}

/** Collects every `repos/*` and `trackers/*` path present at any commit in the segment (plus prior checkpoint). */
async function collectSegmentSubjects(
  pass: Pass,
  loaded: LoadedHead,
): Promise<string[]> {
  const paths = new Set<string>();
  if (loaded.checkpoint !== null) {
    const cp = loaded.checkpoint.checkpoint;
    for (const key of Object.keys(cp.subjects)) paths.add(key);
    for (const file of await listValidSubjectFiles(pass, cp.atCommit)) {
      if (!Object.hasOwn(cp.subjects, file))
        refuse(
          `checkpoint-disputed: checkpoint ${cp.sequence} omits ${file}, which exists at ${cp.atCommit}`,
        );
    }
  }
  for (const oid of loaded.walkCommits) {
    for (const file of await listValidSubjectFiles(pass, oid)) paths.add(file);
  }
  return [...paths].sort(byCodeUnit);
}

type ReadSubjectFiles = NonNullable<Pass["store"]["readSubjectFiles"]>;

// One wave of the GitHub adapter's eight parallel queries of 50 blobs each.
const SUBJECTS_PER_READ = 400;

function* subjectBatches(paths: readonly string[]): Generator<string[]> {
  for (let at = 0; at < paths.length; at += SUBJECTS_PER_READ)
    yield paths.slice(at, at + SUBJECTS_PER_READ);
}

function readSubjectBatch(
  pass: Pass,
  readFiles: ReadSubjectFiles,
  oid: string,
  paths: readonly string[],
): Promise<(string | null)[]> {
  return read(
    pass,
    `reading subject records at ${oid}`,
    () => readFiles(oid, paths),
    (value): value is (string | null)[] =>
      Array.isArray(value) &&
      value.length === paths.length &&
      [...value].every(isTextOrNull),
    "history-unreadable",
  );
}

interface SubjectState extends ModeBaseline {
  versions: number;
}

async function checkpointSubjects(
  pass: Pass,
  { checkpoint }: LoadedHead,
  readFiles: ReadSubjectFiles,
): Promise<Map<string, SubjectState>> {
  const verified = new Map<string, SubjectState>();
  if (checkpoint === null) return verified;

  const cp = checkpoint.checkpoint;
  for (const path of await listValidSubjectFiles(pass, cp.atCommit)) {
    if (!Object.hasOwn(cp.subjects, path))
      refuse(
        `checkpoint-disputed: checkpoint ${cp.sequence} omits ${path}, which exists at ${cp.atCommit}`,
      );
  }
  for (const paths of subjectBatches(Object.keys(cp.subjects))) {
    const texts = await readSubjectBatch(pass, readFiles, cp.atCommit, paths);
    for (const [i, path] of paths.entries()) {
      const baseline = await baselineForSubject(
        pass,
        checkpoint,
        path,
        texts[i],
      );
      if (baseline !== null) verified.set(path, { ...baseline, versions: 0 });
    }
  }
  return verified;
}

async function verifySubjectChanges(
  verified: Map<string, SubjectState>,
  oid: string,
  paths: readonly string[],
  texts: readonly (string | null)[],
): Promise<void> {
  for (const [i, path] of paths.entries()) {
    const text = texts[i];
    if (text == null)
      refuse(
        `history-unreadable: ${path} appeared in the tree listing but could not be read at ${oid}`,
      );
    const previous = verified.get(path);
    if (text === previous?.text) continue;
    const versions = (previous?.versions ?? 0) + 1;
    const digest = await sha256Hex(text);
    const record = verifyModeVersion(
      path,
      versions,
      { text, digest },
      previous ?? null,
    );
    const everManaged =
      (previous?.everManaged ?? false) || record.mode === "managed";
    verified.set(path, { text, record, digest, everManaged, versions });
  }
}

/** Read each tree once and retain only the latest verified record for each subject. */
async function subjectsByCommit(
  pass: Pass,
  loaded: LoadedHead,
  readFiles: ReadSubjectFiles,
): Promise<Record<string, CheckpointSubjectEntry>> {
  const verified = await checkpointSubjects(pass, loaded, readFiles);
  for (const oid of loaded.walkCommits) {
    const paths = await listValidSubjectFiles(pass, oid);
    const present = new Set(paths);
    for (const path of verified.keys()) {
      if (!present.has(path))
        refuse(`history-disputed: ${path} was deleted at commit ${oid}`);
    }

    for (const batch of subjectBatches(paths)) {
      const texts = await readSubjectBatch(pass, readFiles, oid, batch);
      await verifySubjectChanges(verified, oid, batch, texts);
    }
  }
  return Object.fromEntries(
    Array.from(verified, ([path, { digest, record, everManaged }]) => [
      path,
      { digest, record, everManaged },
    ]),
  );
}

async function subjectsByPath(
  pass: Pass,
  loaded: LoadedHead,
): Promise<Record<string, CheckpointSubjectEntry>> {
  const subjects: Record<string, CheckpointSubjectEntry> = {};
  for (const path of await collectSegmentSubjects(pass, loaded)) {
    const baseline = await baselineForSubject(pass, loaded.checkpoint, path);
    const versions = await versionsOf(
      pass,
      loaded.walkCommits,
      path,
      baseline?.text ?? null,
    );
    const verified = verifyModeHistoryFrom(path, baseline, versions);
    if (verified.latest === null || verified.digest === null)
      refuse(
        `history-unreadable: ${path} appeared in the tree listing but could not be read along the segment`,
      );
    subjects[path] = {
      digest: verified.digest,
      record: verified.latest,
      everManaged: verified.everManaged,
    };
  }
  return subjects;
}

function checkDeclarationConsistency(
  declaration: OrgDefault | null,
  subjects: Readonly<Record<string, CheckpointSubjectEntry>>,
): void {
  if (declaration === null) return;
  for (const [path, entry] of Object.entries(subjects)) {
    if (path.startsWith("repos/") && entry.everManaged)
      refuse(
        `namespace-declaration-contradicted: ${ORG_DEFAULT_PATH} declares the namespace never enrolled, yet ${path} was managed`,
      );
  }
}

function requireMonotonicClock(
  registry: Registry,
  loaded: LoadedHead,
  maxRecordTime: number,
): number {
  const createdAtMs = registry.nowMs();
  if (!isCount(createdAtMs))
    refuse("invalid-input: clock did not return a safe integer >= 0");
  const priorTime = loaded.checkpoint?.checkpoint.createdAtMs ?? 0;
  const floorMs = Math.max(maxRecordTime, priorTime);
  if (createdAtMs < floorMs)
    refuse(
      `clock-behind-registry: this clock reads ${createdAtMs}, before the registry's ${floorMs}`,
    );
  return createdAtMs;
}

function nextCheckpointCoordinates(loaded: LoadedHead): {
  sequence: number;
  commitHeight: number;
  rootCommit: string;
  priorCheckpoint: CheckpointPayload["priorCheckpoint"];
} {
  const prev = loaded.checkpoint;
  const sequence = prev === null ? 1 : prev.checkpoint.sequence + 1;
  const commitHeight =
    prev === null
      ? loaded.chain.length
      : prev.checkpoint.commitHeight + (loaded.chain.length - 1);
  if (!Number.isSafeInteger(sequence) || !Number.isSafeInteger(commitHeight))
    refuse("checkpoint-exhausted: sequence or commitHeight is not safe");
  return {
    sequence,
    commitHeight,
    rootCommit:
      prev === null ? (loaded.chain[0] as string) : prev.checkpoint.rootCommit,
    priorCheckpoint:
      prev === null
        ? null
        : {
            sequence: prev.checkpoint.sequence,
            commitOid: prev.commitOid,
            atCommit: prev.checkpoint.atCommit,
            digest: prev.digest,
          },
  };
}

/** Builds the verified checkpoint payload at `loaded.head`, checking every subject and `org-default.json`. */
async function buildPayload(
  registry: Registry,
  pass: Pass,
  loaded: LoadedHead,
): Promise<CheckpointPayload> {
  const readFiles = pass.store.readSubjectFiles;
  const subjects =
    readFiles === undefined
      ? await subjectsByPath(pass, loaded)
      : await subjectsByCommit(pass, loaded, readFiles);
  const declBaseline = await baselineForDeclaration(pass, loaded.checkpoint);
  const declVersions = await versionsOf(
    pass,
    loaded.walkCommits,
    ORG_DEFAULT_PATH,
    declBaseline?.text ?? null,
  );
  const declaration = verifyDeclarationHistoryFrom(declBaseline, declVersions);
  checkDeclarationConsistency(declaration.latest, subjects);
  let maxRecordTime = declaration.latest?.updatedAtMs ?? 0;
  for (const { record } of Object.values(subjects))
    maxRecordTime = Math.max(maxRecordTime, record.updatedAtMs);
  const createdAtMs = requireMonotonicClock(registry, loaded, maxRecordTime);
  const coords = nextCheckpointCoordinates(loaded);
  return {
    schemaVersion: 1,
    sequence: coords.sequence,
    registry: {
      forgeId: registry.location.forgeId,
      ownerId: registry.location.ownerId,
      repository: registry.location.repository,
      branch: registry.location.branch,
    },
    rootCommit: coords.rootCommit,
    atCommit: loaded.head,
    commitHeight: coords.commitHeight,
    createdAtMs,
    priorCheckpoint: coords.priorCheckpoint,
    declaration:
      declaration.latest === null || declaration.digest === null
        ? null
        : { digest: declaration.digest, record: declaration.latest },
    subjects,
  };
}

/** Signs `payload`, verifies the signature against `publicKey`, and returns the serialized checkpoint. */
async function signAndVerify(
  payload: CheckpointPayload,
  signer: CheckpointInput["signer"],
  publicKey: string,
): Promise<{ checkpoint: Checkpoint; text: string }> {
  const bytes = checkpointSigningBytes(payload, signer.keyId, "ed25519");
  let rawSig: Uint8Array;
  try {
    rawSig = await signer.sign(bytes.slice());
  } catch (error) {
    refuse(`checkpoint-sign-failed: ${messageOf(error)}`, error);
  }
  if (
    !(rawSig instanceof Uint8Array) ||
    rawSig.length !== ED25519_SIGNATURE_BYTES
  )
    refuse(
      `checkpoint-sign-failed: signer did not return a ${ED25519_SIGNATURE_BYTES}-byte Ed25519 signature`,
    );
  const signature = encodeBase64Url(rawSig);
  const checked = await verifyEd25519Signature(publicKey, signature, bytes);
  if (!checked.ok)
    refuse(
      `checkpoint-untrusted: signer ${signer.keyId} signature could not be verified (${checked.problem})`,
      checked.cause,
    );
  if (!checked.valid)
    refuse(
      `checkpoint-untrusted: signer ${signer.keyId} produced a signature that does not verify against its trusted public key`,
    );
  const checkpoint: Checkpoint = {
    ...payload,
    authority: { keyId: signer.keyId, algorithm: "ed25519", signature },
  };
  const text = serializeCheckpoint(checkpoint);
  return { checkpoint, text };
}

function summarizeCheckpoint(
  checkpoint: Checkpoint,
  commitOid: string,
  digest: string,
): VerifiedCheckpoint {
  return {
    sequence: checkpoint.sequence,
    commitOid,
    atCommit: checkpoint.atCommit,
    rootCommit: checkpoint.rootCommit,
    commitHeight: checkpoint.commitHeight,
    createdAtMs: checkpoint.createdAtMs,
    subjectCount: Object.keys(checkpoint.subjects).length,
    hasDeclaration: checkpoint.declaration !== null,
    keyId: checkpoint.authority.keyId,
    digest,
  };
}

async function selfValidateCheckpoint(
  text: string,
  loaded: LoadedHead,
): Promise<void> {
  const selfParsed = parseCheckpoint(text);
  if (!selfParsed.ok)
    refuse(`checkpoint-corrupt: candidate checkpoint ${selfParsed.problem}`);
  await verifyCheckpointDeclaration(selfParsed.value);
  if (loaded.checkpoint !== null)
    verifyCheckpointProgression(
      loaded.checkpoint.checkpoint,
      loaded.checkpoint.commitOid,
      selfParsed.value,
    );
}

async function checkpointLanded(
  pass: Pass,
  loadedHead: string,
  commit: string,
  checkpoint: Checkpoint,
  checkpointFile: string,
  digest: string,
  after: LoadedHead,
): Promise<boolean> {
  if (commit === loadedHead || after.checkpoint === null) return false;
  const afterAtCommit = after.checkpoint.checkpoint.atCommit;
  if (!(await descendsFrom(pass, commit, after.chain, afterAtCommit)))
    return false;
  if (
    after.checkpoint.commitOid === commit &&
    after.checkpoint.digest === digest
  )
    return true;
  if (after.checkpoint.checkpoint.sequence <= checkpoint.sequence) return false;
  const committedText = await readCheckpointFile(pass, commit);
  if (committedText !== checkpointFile) return false;
  await readCheckpointDocument(pass, commit, committedText);
  return true;
}

/** Creates, signs, commits, and verifies a registry checkpoint at the current verified head. */
export async function applyCheckpoint(
  registry: Registry,
  input: CheckpointInput,
  signal?: AbortSignal,
): Promise<VerifiedCheckpoint> {
  checkRegistryConfig(registry);
  if (input.deadlineMs !== undefined && !isCount(input.deadlineMs))
    refuse("invalid-input: deadlineMs is not a safe integer >= 0");
  const keyIdIssue = idProblem(input.signer?.keyId);
  if (keyIdIssue !== null)
    refuse(`invalid-input: checkpoint signer keyId ${keyIdIssue}`);
  const trusted = registry.checkpointKeys.find(
    (key) => key.keyId === input.signer.keyId,
  );
  if (trusted === undefined)
    refuse(
      `checkpoint-untrusted: signer key ${input.signer.keyId} is not a trusted checkpoint authority`,
    );

  let lastFailure: { failed: string; cause?: unknown } | null = null;
  for (let attempt = 1; attempt <= MAX_SWAPS; attempt += 1) {
    const pass = newPass(registry, input.deadlineMs, signal);
    const continuity = registry.continuity.begin();
    const loaded = await loadVerifiedHead(registry, pass);
    const loadedAtCommit = loaded.checkpoint?.checkpoint.atCommit ?? null;
    await continuity.verify(pass, loaded.head, loaded.chain, loadedAtCommit);

    const payload = await buildPayload(registry, pass, loaded);
    await continuity.record(pass, loaded.head, loaded.chain, loadedAtCommit);
    const { checkpoint, text } = await signAndVerify(
      payload,
      input.signer,
      trusted.publicKey,
    );
    await selfValidateCheckpoint(text, loaded);
    const files = await checkpointFiles(text);
    const checkpointFile = files[CHECKPOINT_PATH];
    const digest = await sha256Hex(checkpointFile);
    const message = `checkpoint ${checkpoint.sequence}: at ${checkpoint.atCommit} (height ${checkpoint.commitHeight})\n\nAttempt: ${crypto.randomUUID()}`;
    const { commit, answer: outcome } = await swapFiles(registry, pass, {
      parent: loaded.head,
      files,
      message,
    });
    lastFailure = typeof outcome === "object" ? outcome : null;

    const verifyPass = newPass(registry, input.deadlineMs);
    const afterContinuity = registry.continuity.begin();
    const after = await loadVerifiedHead(registry, verifyPass);
    const afterAtCommit = after.checkpoint?.checkpoint.atCommit ?? null;
    await afterContinuity.verify(
      verifyPass,
      after.head,
      after.chain,
      afterAtCommit,
    );
    const landed =
      outcome !== "conflict" &&
      (await checkpointLanded(
        verifyPass,
        loaded.head,
        commit,
        checkpoint,
        checkpointFile,
        digest,
        after,
      ));
    await afterContinuity.record(
      verifyPass,
      after.head,
      after.chain,
      afterAtCommit,
    );
    if (landed) return summarizeCheckpoint(checkpoint, commit, digest);
    if (outcome === "updated")
      refuse(
        "readback-mismatch: the checkpoint update landed but could not be verified on readback",
      );
    checkStopped(signal);
  }

  if (lastFailure !== null)
    refuse(
      `registry-update-failed: ${MAX_SWAPS} checkpoint updates did not land, the last without an answer (last: ${lastFailure.failed})`,
      lastFailure.cause,
    );
  return refuse(
    `registry-contended: ${MAX_SWAPS} checkpoint updates lost to concurrent registry writes`,
  );
}
