/**
 * Seals a study, and finds a sealed one again.
 *
 * The seal is the store's study record: every case, exclusion, asset and
 * input digest, under an identifier that is the digest of them all. Beside the
 * database, `studies/<id>/sealed.json` keeps what a later step needs to build
 * the same runs again. It quotes no evidence. The evidence goes into the store
 * as texts, which an expiry clears, and is rebuilt from Git when a step needs
 * it.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isMapping, jigHome } from "../../../plugin/shared/config-layers.ts";
import {
  attempt,
  failed,
  ok,
  type Outcome,
} from "../../../plugin/shared/outcome.ts";
import { isoFromMs } from "../../../plugin/shared/time.ts";
import { canonicalJson, digestOf } from "../canonical.ts";
import type { CaseManifest, EvidenceRecord } from "../contract.ts";
import type { ResolvedProcedure } from "../resolve/types.ts";
import type { PreparedRun } from "../run.ts";
import { stored } from "../store/facts.ts";
import { studyId } from "../store/ingest.ts";
import { studyDirectory, writeAtomically } from "../store/location.ts";
import {
  parseRecord,
  type StudyCase,
  type StudyRecord,
} from "../store/records.ts";
import { openStore, type Store, type StoreCode } from "../store/store.ts";
import { type Plan, PROTOCOL } from "./plan.ts";
import type { Ready } from "./prepare.ts";
import type { Chosen } from "./select.ts";
import type { Study } from "./study-file.ts";

/** One procedure's run as it was prepared. */
export interface SealedRun {
  instance: string;
  /** The digest of everything that decides the run, the route and its price included. */
  digest: string;
  /** The most it can cost, in micro-dollars. */
  maximum_micros: number;
  cases: {
    case: string;
    /** The digest of the case's manifest. */
    manifest: string;
    /** Why it is neither checked nor sent; `null` when it is both. */
    incomplete: { code: string; reason: string } | null;
  }[];
}

export interface Sealed {
  version: 1;
  id: string;
  repository: string;
  sealed_at: string;
  /** The private study file it was sealed from. */
  file: string;
  /** What its cases are frozen under. */
  token: string;
  plan: Plan;
  runs: SealedRun[];
  texts_left_out: LeftOut[];
}

/** A sealed study, its store open. The caller closes the store. */
export interface SealedStudy {
  sealed: Sealed;
  record: StudyRecord;
  store: Store;
  /** The study's own directory. */
  directory: string;
}

const SEAL_FILE = "sealed.json";
/** The longest text of a gap the store takes. */
const MOST_GAP = 2_000;

/** What a sealed study's file is held to: a digest over the parts a later step relies on. */
const sealDigest = ({ plan, runs }: Pick<Sealed, "plan" | "runs">): string =>
  digestOf({ plan, runs });

const sealedRun = ({
  digest,
  input,
  cases,
  maximumMicros,
}: PreparedRun): SealedRun => ({
  instance: input.instance.id,
  digest,
  maximum_micros: maximumMicros,
  cases: cases.map(({ snapshot, incomplete }) => ({
    case: snapshot.manifest.case,
    manifest: snapshot.digest,
    incomplete:
      incomplete === null
        ? null
        : { code: incomplete.code, reason: incomplete.reason },
  })),
});

const inputOf = (record: EvidenceRecord): StudyCase["inputs"][number] => ({
  id: record.id,
  reader: record.id,
  readerVersion: record.readerVersion,
  repository: record.repository,
  revision: record.revision,
  scope: record.scope,
  observedAt: record.observedAt,
  content: record.digest,
  required: true,
  coverage: record.coverage,
  gap: record.gap?.slice(0, MOST_GAP) ?? null,
});

const caseOf = (
  { cohort, basis, at }: Chosen,
  { instance, case: name, base, head, evidence }: CaseManifest,
  snapshot: string,
): StudyCase => ({
  instance,
  case: name,
  cohort,
  basis,
  base,
  head,
  headCommitTime: at,
  snapshot,
  inputs: evidence.map(inputOf),
});

/** The cases of every run as the store keeps them, in the order they run. */
function casesOf({ runs, plan }: Ready): StudyCase[] {
  return runs.flatMap(({ input, cases }) => {
    const chosen = new Map(
      plan.selections
        .find(({ instance }) => instance === input.instance.id)
        ?.cases.map((one) => [one.case, one]),
    );
    return cases.flatMap(({ snapshot: { manifest, digest } }) => {
      const one = chosen.get(manifest.case);
      return one === undefined ? [] : [caseOf(one, manifest, digest)];
    });
  });
}

const instanceOf = ({
  id,
  provenance,
  requested,
  capabilities,
}: ResolvedProcedure): StudyRecord["instances"][number] => ({
  instance: id,
  definition: provenance.definitionDigest,
  assets: provenance.assets.map(({ path, sha256 }) => ({
    path,
    digest: sha256,
  })),
  settings: requested.settingsDigest,
  input: requested.executableInputsDigest,
  profile: digestOf(capabilities.granted.hostBinding),
});

function recordOf(
  study: Study,
  ready: Ready,
  sealedAt: string,
  runs: SealedRun[],
): StudyRecord {
  const { plan, procedures, runner } = ready;
  return {
    version: 1,
    type: "study",
    repository: study.repository,
    protocol: { reference: PROTOCOL, digest: plan.protocol },
    sealedAt,
    sources: [
      { name: study.repository, revision: study.range.end },
      ...study.pins.map(({ alias, revision }) => ({
        name: `catalog:${alias}`,
        revision,
      })),
      { name: "seal", revision: sealDigest({ plan, runs }) },
      { name: "runner", revision: runner.identity },
    ],
    instances: procedures.map(instanceOf),
    cases: casesOf(ready),
    exclusions: plan.selections.flatMap(({ instance, exclusions }) =>
      exclusions.map(({ case: name, reason }) => ({
        instance,
        case: name,
        reason,
      })),
    ),
  };
}

/** The texts of a study's evidence by their digest: each manifest, and each piece it names. */
function textsOf({ runs }: Ready): Map<string, string> {
  const texts = new Map<string, string>();
  for (const { cases } of runs)
    for (const { snapshot } of cases) {
      texts.set(snapshot.digest, canonicalJson(snapshot.manifest));
      for (const { id, digest } of snapshot.manifest.evidence) {
        const text = snapshot.contents.get(id);
        if (digest !== null && text !== undefined) texts.set(digest, text);
      }
    }
  return texts;
}

/** The store takes no text that is too long, or that its own rules call unsafe. */
const REFUSED: ReadonlySet<StoreCode> = new Set([
  "invalid-record",
  "unsanitized",
]);

/** A text the store did not take, by its digest, and the store's reason. */
export interface LeftOut {
  digest: string;
  code: string;
  reason: string;
}

/** Put the evidence into the store; the texts it does not take. They are rebuilt from Git like the others. */
function keepTexts(
  store: Store,
  id: string,
  at: string,
  texts: ReadonlyMap<string, string>,
): Outcome<LeftOut[], StoreCode> {
  const left: LeftOut[] = [];
  for (const [digest, content] of texts) {
    const bundle = { version: 1, type: "bundle", study: id, digest, at };
    const kept = store.record({ ...bundle, content });
    if (kept.ok) continue;
    const { code, reason } = kept.failure;
    if (!REFUSED.has(code)) return kept;
    left.push({ digest, code, reason });
  }
  return ok(left);
}

export interface SealResult {
  study: string;
  directory: string;
  /** Whether the study was not sealed before. */
  created: boolean;
  /** Pieces of evidence the store did not take, which the grader's packet has no text of. */
  texts_left_out: LeftOut[];
}

/** Another study of `directory`'s store that keeps its attempts under `token`. */
function sharing(directory: string, token: string): string | null {
  const root = dirname(directory);
  if (!existsSync(root)) return null;
  return (
    readdirSync(root).find((name) => {
      const other = readOwn<Sealed>(join(root, name), SEAL_FILE);
      return (
        name !== basename(directory) && other.ok && other.value?.token === token
      );
    }) ?? null
  );
}

/** Seal `ready`. A study that differs in nothing but the time is the one that was sealed first. */
export function sealStudy(
  study: Study,
  ready: Ready,
  env: Record<string, string | undefined>,
  nowMs: number,
): Outcome<SealResult, StoreCode | "damaged"> {
  const sealedAt = isoFromMs(nowMs);
  const runs = ready.runs.map(sealedRun);
  const record = recordOf(study, ready, sealedAt, runs);
  const valid = parseRecord(record);
  if (!valid.ok) return valid;
  const opened = openStore(study.repository, env);
  if (!opened.ok) return opened;
  const store = opened.value;
  try {
    const id = studyId(record);
    const directory = studyDirectory(store.directory, id);
    const before = readOwn<Sealed>(directory, SEAL_FILE);
    if (!before.ok) return before;
    if (before.value !== null)
      return ok({
        study: id,
        directory,
        created: false,
        texts_left_out: before.value.texts_left_out,
      });
    const other = sharing(directory, ready.token);
    if (other !== null)
      return failed(
        "conflict",
        `${other} is sealed over the same choices with other evidence, so a reader or Git no longer answers as it did, and both would share their attempts. Run that one from the Jig revision that sealed it`,
      );
    // The token claim and the study record land in one transaction: two
    // preparations of one plan with other evidence cannot both seal.
    const kept = store.seal(record, ready.token, id);
    if (!kept.ok) return kept;
    const left = keepTexts(store, id, sealedAt, textsOf(ready));
    if (!left.ok) return left;
    const sealed: Sealed = {
      version: 1,
      id,
      repository: study.repository,
      sealed_at: sealedAt,
      file: study.file,
      token: ready.token,
      plan: ready.plan,
      runs,
      texts_left_out: left.value,
    };
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    // Last, so a study that has this file has everything else.
    const written = writeOwn(directory, SEAL_FILE, sealed);
    return written.ok
      ? ok({
          study: id,
          directory,
          created: true,
          texts_left_out: left.value,
        })
      : written;
  } finally {
    store.close();
  }
}

/** Write `value` as the file `name` of a study's directory. */
export const writeOwn = (
  directory: string,
  name: string,
  value: unknown,
): Outcome<void, "write-failed"> =>
  writeAtomically(directory, name, `${JSON.stringify(value, null, 2)}\n`);

/** What the file `name` of a study's directory holds, as this tool wrote it; `null` when there is none. */
export function readOwn<T>(
  directory: string,
  name: string,
): Outcome<T | null, "damaged"> {
  const path = join(directory, name);
  if (!existsSync(path)) return ok(null);
  return attempt("damaged", `${path} is not the file this tool wrote`, () =>
    stored<T>(readFileSync(path, "utf8")),
  );
}

/** Where the study `id` was sealed: the one store of this host that has it. */
function directoryOf(
  id: string,
  env: Record<string, string | undefined>,
): string | null {
  const root = join(jigHome(env), "procedures");
  if (!/^[0-9a-f]{64}$/.test(id) || !existsSync(root)) return null;
  return (
    readdirSync(root)
      .map((store) => studyDirectory(join(root, store), id))
      .find((directory) => existsSync(join(directory, SEAL_FILE))) ?? null
  );
}

/** Whether `value` is what was sealed under `record`: its digest is in the record, and the record's is the study. */
function isSealed(
  id: string,
  value: unknown,
  record: StudyRecord,
): value is Sealed {
  if (!isMapping(value)) return false;
  const { plan, runs } = value as unknown as Sealed;
  const digest = attempt("damaged", "the seal", () =>
    sealDigest({ plan, runs }),
  );
  return (
    digest.ok &&
    studyId(record) === id &&
    record.sources.some(
      ({ name, revision }) => name === "seal" && revision === digest.value,
    )
  );
}

/** Open the sealed study `id`. */
export function openStudy(
  id: string,
  env: Record<string, string | undefined>,
  nowMs: number,
): Outcome<SealedStudy, StoreCode | "unknown-study" | "damaged"> {
  const directory = directoryOf(id, env);
  if (directory === null)
    return failed("unknown-study", `no study ${id} is sealed on this host`);
  const read = readOwn<Sealed>(directory, SEAL_FILE);
  if (!read.ok) return read;
  const opened = openStore(String(read.value?.repository), env, {
    existing: true,
  });
  if (!opened.ok) return opened;
  const store = opened.value;
  const record = store
    .facts(nowMs)
    .studies.find((study) => study.id === id)?.record;
  if (record !== undefined && isSealed(id, read.value, record))
    return ok({ sealed: read.value, record, store, directory });
  store.close();
  return failed(
    "damaged",
    `${join(directory, SEAL_FILE)} is not what was sealed as ${id}`,
  );
}
