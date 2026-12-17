// Scope: the reconciliation. It compares the evidence a change requires, the
// evidence the runner selected and the evidence that was completed, and
// holds the boundary map's obligations from the base to the candidate. It
// fails on evidence that is missing, stale (made from other inputs), failed,
// skipped or zero-case, and on an obligation that was removed or left
// pointing at a moved handler without a replacement or a justified
// retirement, even when every task that ran passed. Pure.
import type { Finding } from "../../lib/findings.ts";
import { MAP_PATH, type Obligation, type Snapshot } from "./boundaries.ts";
import type { Evidence } from "./evidence.ts";
import { releaseLineProblems } from "./lines.ts";
import { type EvidenceKey, keyId } from "./select.ts";

/** What a retirement must say before it excuses a removed obligation. */
export const MIN_REASON_LENGTH = 10;

export interface ReconcileInput {
  required: EvidenceKey[];
  /** What the runner said it would run. */
  selected: EvidenceKey[];
  /** What the tasks wrote. */
  evidence: Evidence[];
  /** Evidence files that could not be read. */
  unreadable?: string[];
  /** The digest of each package's inputs now. */
  digests: Record<string, string>;
  /** The base snapshot; absent when scope was uncertain. */
  base?: Snapshot | undefined;
  candidate: Snapshot;
}

const finding = (
  rule: string,
  problem: string,
  remedy: string,
  file?: string,
): Finding => ({ rule, problem, remedy, ...(file ? { file } : {}) });

/** Obligations the base had that the candidate dropped without a replacement or a reason. */
function removedProblems(
  base: Snapshot | undefined,
  candidate: Snapshot,
): Finding[] {
  const map = candidate.map;
  const retired = new Map(map.retirements.map((r) => [r.id, r.reason]));
  const replaced = new Set(map.obligations.flatMap((o) => o.replaces ?? []));
  const gone = (base?.map.obligations ?? []).filter(
    (old) =>
      !map.obligations.some((o) => o.id === old.id) && !replaced.has(old.id),
  );
  return gone.flatMap((old) => {
    const reason = retired.get(old.id);
    if (reason !== undefined && reason.trim().length >= MIN_REASON_LENGTH)
      return [];
    return [
      finding(
        "obligation-removed",
        reason === undefined
          ? `obligation ${old.id} (handler ${old.handler}) is gone with no replacement and no retirement`
          : `obligation ${old.id} is retired without a reason a reader can judge`,
        "keep the obligation with its new handler path, name its successor in `replaces`, or add a retirement with the reason",
        MAP_PATH,
      ),
    ];
  });
}

/** Obligations kept under their id whose evidence task is not the base's. */
function changedEvidenceProblems(
  base: Snapshot | undefined,
  candidate: Snapshot,
): Finding[] {
  const map = candidate.map;
  const retired = new Set(
    map.retirements
      .filter((r) => r.reason.trim().length >= MIN_REASON_LENGTH)
      .map((r) => r.id),
  );
  const replaced = new Set(map.obligations.flatMap((o) => o.replaces ?? []));
  return map.obligations.flatMap((o) => {
    const old = base?.map.obligations.find((b) => b.id === o.id);
    if (!old || old.evidence === o.evidence) return [];
    if (retired.has(o.id) || replaced.has(o.id)) return [];
    return [
      finding(
        "obligation-evidence-changed",
        `obligation ${o.id} was proved by ${old.evidence} and now names ${o.evidence}`,
        "keep the evidence task, or retire the obligation with a reason, or replace it under a new id with `replaces`",
        MAP_PATH,
      ),
    ];
  });
}

/** What is wrong with one candidate obligation: its handler, its package, its task. */
function pointingProblem(
  o: Obligation,
  candidate: Snapshot,
): Finding | undefined {
  const pkg = candidate.packages.find((p) => p.name === o.package);
  if (!candidate.files.includes(o.handler))
    return finding(
      "obligation-handler-missing",
      `obligation ${o.id} points at ${o.handler}, which no longer exists (moved or deleted)`,
      "point the obligation at the handler's new path, or retire it with a reason",
      MAP_PATH,
    );
  if (!pkg || !o.handler.startsWith(`${pkg.dir}/`))
    return finding(
      "obligation-package",
      `obligation ${o.id} names package ${o.package}, which does not own ${o.handler}`,
      "name the package whose directory holds the handler",
      MAP_PATH,
    );
  if (!pkg.tasks.includes(o.evidence))
    return finding(
      "obligation-evidence",
      `obligation ${o.id} needs the ${o.evidence} task, which ${o.package} does not define`,
      `add a ${o.evidence} script to the package, or name a task it has`,
      MAP_PATH,
    );
  return undefined;
}

/** The obligations the candidate gave up or left pointing nowhere. */
export function obligationProblems(
  base: Snapshot | undefined,
  candidate: Snapshot,
): Finding[] {
  const retired = new Set(candidate.map.retirements.map((r) => r.id));
  const pointing = candidate.map.obligations
    .filter((o) => !retired.has(o.id))
    .flatMap((o) => pointingProblem(o, candidate) ?? []);
  return [
    ...removedProblems(base, candidate),
    ...changedEvidenceProblems(base, candidate),
    ...pointing,
  ];
}

/** What is wrong with the record one required task left (the record may be missing). */
function recordProblems(
  key: EvidenceKey,
  record: Evidence | undefined,
  input: ReconcileInput,
): Finding[] {
  const id = keyId(key);
  if (!record)
    return [
      finding(
        "evidence-missing",
        `${id} left no evidence`,
        "run the task through the package check; every required task must complete",
      ),
    ];
  const found: Finding[] = [];
  if (record.inputDigest !== input.digests[key.package])
    found.push(
      finding(
        "evidence-stale",
        `${id} was made from other inputs than the current ones`,
        "rerun the task on the current inputs",
      ),
    );
  if (record.status !== "passed")
    found.push(
      finding(
        "evidence-failed",
        `${id} reported ${record.status}`,
        "fix the failure and rerun",
      ),
    );
  if (record.cases <= 0 || record.skipped > 0)
    found.push(
      finding(
        "evidence-empty",
        `${id} ran ${record.cases} case(s) and skipped ${record.skipped}; zero or skipped cases are not a pass`,
        "make the task run every case it owes",
      ),
    );
  return found;
}

/** Obligations of the package that its replay evidence does not list as run. */
function replayProblems(
  key: EvidenceKey,
  record: Evidence | undefined,
  input: ReconcileInput,
): Finding[] {
  if (key.task !== "replay" || !record) return [];
  const covered = new Set(record.covered ?? []);
  return input.candidate.map.obligations
    .filter(
      (o) =>
        o.package === key.package &&
        o.evidence === "replay" &&
        !covered.has(o.id),
    )
    .map((o) =>
      finding(
        "obligation-not-replayed",
        `${keyId(key)} did not replay obligation ${o.id}`,
        "add a replay suite named for the obligation id",
      ),
    );
}

/** Every way the completed evidence falls short of what was required. */
export function reconcile(input: ReconcileInput): Finding[] {
  const selected = new Set(input.selected.map(keyId));
  const unreadable = (input.unreadable ?? []).map((file) =>
    finding(
      "evidence-unreadable",
      "an evidence file cannot be read as evidence",
      "rerun the package check; it rewrites the evidence",
      file,
    ),
  );
  const perKey = input.required.flatMap((key) => {
    const record = input.evidence.find(
      (e) => e.package === key.package && e.task === key.task,
    );
    const unselected = selected.has(keyId(key))
      ? []
      : [
          finding(
            "evidence-not-selected",
            `${keyId(key)} is required by this change but the runner did not select it`,
            "declare the task in turbo.json and the script in the package",
          ),
        ];
    return [
      ...unselected,
      ...recordProblems(key, record, input),
      ...replayProblems(key, record, input),
    ];
  });
  return [
    ...unreadable,
    ...perKey,
    ...obligationProblems(input.base, input.candidate),
    ...releaseLineProblems(input.candidate),
  ];
}
