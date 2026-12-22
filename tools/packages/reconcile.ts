// Scope: the reconciliation. It compares the evidence a change requires, the
// evidence the runner selected and the evidence that was completed, and
// holds the boundary map's obligations from the base to the candidate. It
// fails on evidence that is missing, stale (made from other inputs), failed,
// skipped or zero-case, and on an obligation that was removed or left
// pointing at a moved handler without a replacement or a justified
// retirement, even when every task that ran passed. Pure.
import type { Finding } from "../../lib/findings.ts";
import {
  justified,
  justifiedRetirements,
  MAP_PATH,
  MIN_REASON_LENGTH,
  type Obligation,
  type Snapshot,
} from "./boundaries.ts";
import type { Evidence } from "./evidence.ts";
import { releaseLineProblems } from "./lines.ts";
import { type EvidenceKey, keyId } from "./select.ts";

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
  /** The digest of each package's `dist/` now (absent when it has none); unset skips the comparison. */
  outputDigests?: Record<string, string | undefined>;
  /** The base snapshot; absent when scope was uncertain. */
  base?: Snapshot | undefined;
  candidate: Snapshot;
}

const finding = (
  rule: string,
  problem: string,
  remedy: string,
  file?: string,
  key?: EvidenceKey,
): Finding => ({
  rule,
  problem,
  remedy,
  ...(file ? { file } : {}),
  ...(key ? { package: key.package, task: key.task } : {}),
});

/** Obligations the base had that the candidate dropped without a replacement or a reason. */
function removedProblems(
  base: Snapshot | undefined,
  candidate: Snapshot,
): Finding[] {
  const map = candidate.map;
  const retired = new Map(map.retirements.map((r) => [r.id, r.reason]));
  const excused = justifiedRetirements(map);
  const replaced = new Set(map.obligations.flatMap((o) => o.replaces ?? []));
  const gone = (base?.map.obligations ?? []).filter(
    (old) =>
      !map.obligations.some((o) => o.id === old.id) && !replaced.has(old.id),
  );
  return gone
    .filter((old) => !excused.has(old.id))
    .map((old) =>
      finding(
        "obligation-removed",
        retired.has(old.id)
          ? `obligation ${old.id} is retired without a reason a reader can judge`
          : `obligation ${old.id} (handler ${old.handler}) is gone with no replacement and no retirement`,
        "keep the obligation with its new handler path, name its successor in `replaces`, or add a retirement with the reason",
        MAP_PATH,
      ),
    );
}

/** Obligations kept under their id whose evidence task is not the base's. */
function changedEvidenceProblems(
  base: Snapshot | undefined,
  candidate: Snapshot,
): Finding[] {
  const map = candidate.map;
  const retired = justifiedRetirements(map);
  return map.obligations.flatMap((o) => {
    const old = base?.map.obligations.find((b) => b.id === o.id);
    if (!old || old.evidence === o.evidence) return [];
    if (retired.has(o.id)) return [];
    return [
      finding(
        "obligation-evidence-changed",
        `obligation ${o.id} was proved by ${old.evidence} and now names ${o.evidence}`,
        "keep the evidence task, or give the obligation a new id that `replaces` this one and retire the old id with a reason",
        MAP_PATH,
      ),
    ];
  });
}

/** `replaces` that takes over itself, or takes over a stronger proof with a weaker one. */
function replacesProblems(
  base: Snapshot | undefined,
  candidate: Snapshot,
): Finding[] {
  const retired = justifiedRetirements(candidate.map);
  const live = new Set(candidate.map.obligations.map((o) => o.id));
  return candidate.map.obligations.flatMap((o) =>
    (o.replaces ?? []).flatMap((id) => {
      if (id === o.id)
        return [
          finding(
            "obligation-replaces-self",
            `obligation ${o.id} replaces itself`,
            "name the obligation it takes over, not its own id",
            MAP_PATH,
          ),
        ];
      if (live.has(id))
        return [
          finding(
            "obligation-replaces-live",
            `obligation ${o.id} replaces ${id}, which is still kept`,
            `remove ${id}, or stop naming it in replaces`,
            MAP_PATH,
          ),
        ];
      const old = base?.map.obligations.find((b) => b.id === id);
      if (!old || old.evidence === o.evidence || retired.has(id)) return [];
      return [
        finding(
          "obligation-replacement-weaker",
          `obligation ${o.id} replaces ${id}, which was proved by ${old.evidence}, with ${o.evidence}`,
          `prove it by ${old.evidence}, or retire ${id} with a reason a reader can judge`,
          MAP_PATH,
        ),
      ];
    }),
  );
}

/** Retirements whose reason is too thin, and ids that are both live and retired. */
function retirementProblems(candidate: Snapshot): Finding[] {
  const map = candidate.map;
  const live = new Set(map.obligations.map((o) => o.id));
  const thin = [
    ...map.retirements.map((r) => ({ what: `retirement of ${r.id}`, ...r })),
    ...map.taskRetirements.map((r) => ({
      what: `retirement of ${r.package}#${r.task}`,
      ...r,
    })),
  ].filter((r) => !justified(r.reason));
  return [
    ...thin.map((r) =>
      finding(
        "retirement-unjustified",
        `the ${r.what} has no reason a reader can judge (at least ${MIN_REASON_LENGTH} characters)`,
        "say why the proof is no longer owed",
        MAP_PATH,
      ),
    ),
    ...map.retirements
      .filter((r) => live.has(r.id))
      .map((r) =>
        finding(
          "obligation-live-and-retired",
          `obligation ${r.id} is both kept and retired`,
          "remove the retirement, or remove the obligation",
          MAP_PATH,
        ),
      ),
  ];
}

/** A handler file: any script file under a package's `src/handlers/`, tests excepted. */
const HANDLER_FILE = /^packages\/[^/]+\/src\/handlers\/.+\.[cm]?[jt]sx?$/;
const HANDLER_TEST = /\.test\.[cm]?[jt]sx?$/;

/** Handler files that no obligation names, or that an obligation proves by anything but a replay. */
function unprovenHandlerProblems(candidate: Snapshot): Finding[] {
  const obligations = candidate.map.obligations;
  return candidate.files
    .filter((f) => HANDLER_FILE.test(f) && !HANDLER_TEST.test(f))
    .flatMap((f) => {
      const named = obligations.filter((o) => o.handler === f);
      if (!named.length)
        return [
          finding(
            "handler-without-obligation",
            `${f} is a handler and no obligation names it`,
            "add an obligation for it in the boundary map, with a replay that imports it",
            MAP_PATH,
          ),
        ];
      return named
        .filter((o) => o.evidence !== "replay")
        .map((o) =>
          finding(
            "handler-evidence",
            `obligation ${o.id} proves the handler ${f} by ${o.evidence}; a handler is proved by a replay`,
            'set "evidence": "replay" and add a replay that imports the handler',
            MAP_PATH,
          ),
        );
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
  const pointing = candidate.map.obligations.flatMap(
    (o) => pointingProblem(o, candidate) ?? [],
  );
  return [
    ...removedProblems(base, candidate),
    ...changedEvidenceProblems(base, candidate),
    ...replacesProblems(base, candidate),
    ...retirementProblems(candidate),
    ...unprovenHandlerProblems(candidate),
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
        undefined,
        key,
      ),
    ];
  const found: Finding[] = [];
  if (record.inputDigest !== input.digests[key.package])
    found.push(
      finding(
        "evidence-stale",
        `${id} was made from other inputs than the current ones`,
        "rerun the task on the current inputs",
        undefined,
        key,
      ),
    );
  if (record.status !== "passed")
    found.push(
      finding(
        "evidence-failed",
        `${id} reported ${record.status}`,
        "fix the failure and rerun",
        undefined,
        key,
      ),
    );
  if (record.cases <= 0 || record.skipped > 0)
    found.push(
      finding(
        "evidence-empty",
        `${id} ran ${record.cases} case(s) and skipped ${record.skipped}; zero or skipped cases are not a pass`,
        "make the task run every case it owes",
        undefined,
        key,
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
  const reached = record.reached ?? {};
  const owed = input.candidate.map.obligations.filter(
    (o) => o.package === key.package && o.evidence === "replay",
  );
  return [
    ...owed
      .filter((o) => !covered.has(o.id))
      .map((o) =>
        finding(
          "obligation-not-replayed",
          `${keyId(key)} did not replay obligation ${o.id}`,
          "add a replay suite named for the obligation id",
          undefined,
          key,
        ),
      ),
    ...owed
      .filter((o) => !(reached[o.id] ?? []).includes(o.handler))
      .map((o) =>
        finding(
          "obligation-handler-not-reached",
          `the replay suite of obligation ${o.id} in ${key.package} does not import ${o.handler}`,
          "import the handler in the replay test file that runs the obligation's suite",
          undefined,
          key,
        ),
      ),
  ];
}

/** A build whose recorded output is not what `dist/` holds now. */
function outputProblems(
  key: EvidenceKey,
  record: Evidence | undefined,
  input: ReconcileInput,
): Finding[] {
  if (key.task !== "build" || !record || !input.outputDigests) return [];
  const now = input.outputDigests[key.package];
  if (record.outputDigest !== undefined && record.outputDigest === now)
    return [];
  return [
    finding(
      "build-output-changed",
      `${keyId(key)} recorded ${record.outputDigest ?? "no output digest"} and dist/ holds ${now ?? "nothing"} now`,
      "rebuild; the artifact the install test and a release use must be the one the build recorded",
      undefined,
      key,
    ),
  ];
}

/** Every way the completed evidence falls short of what was required. */
export function reconcile(input: ReconcileInput): Finding[] {
  const selected = new Set(input.selected.map(keyId));
  const unreadable = (input.unreadable ?? []).map((file) =>
    finding(
      "evidence-unreadable",
      `an evidence file cannot be read as evidence: ${file}`,
      "rerun the package check; it rewrites the evidence",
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
            undefined,
            key,
          ),
        ];
    return [
      ...unselected,
      ...recordProblems(key, record, input),
      ...replayProblems(key, record, input),
      ...outputProblems(key, record, input),
    ];
  });
  return [
    ...unreadable,
    ...perKey,
    ...obligationProblems(input.base, input.candidate),
    ...releaseLineProblems(input.candidate),
  ];
}
