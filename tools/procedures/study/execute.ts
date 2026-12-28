/**
 * Runs a sealed study, and checks one again.
 *
 * Both build every case from Git again first and refuse a study that is no
 * longer the sealed one. `runStudy` then makes the attempts that are still
 * missing, copies them into the findings store and writes the grading packet.
 * An attempt is made once: a second run asks nobody twice and records the
 * same facts. `verifyStudy` runs the completed checks again and compares,
 * and records nothing.
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { jigHome } from "../../../plugin/shared/config-layers.ts";
import {
  attempt,
  failed,
  ok,
  type Outcome,
} from "../../../plugin/shared/outcome.ts";
import { closeDatabase } from "../../../plugin/shared/records/db.ts";
import { isoFromMs } from "../../../plugin/shared/time.ts";
import { digestOf } from "../canonical.ts";
import {
  type CaseResult,
  authorityStill,
  type PreparedRun,
  type RunReport,
  runCheck,
  runPrepared,
} from "../run.ts";
import {
  type Arm,
  type Attempts,
  eraseResponses,
  findAttempt,
  openAttempts,
  recover,
} from "../spend.ts";
import { digestOf as storedDigest } from "../store/identity.ts";
import { PACKET_FILE } from "../store/location.ts";
import type { StoreCode } from "../store/store.ts";
import type { StudyHost } from "./host.ts";
import { GRADES_FILE, KEY_FILE, RUN_FILE } from "./files.ts";
import { buildPacket, type Packet, type PacketKey } from "./packet.ts";
import {
  attemptsIn,
  completePairs,
  hasExpiredWords,
  settledReport,
  unfinishedCases,
} from "./pairs.ts";
import {
  type CaseName,
  readArchive,
  type Ready,
  readyStudy,
} from "./prepare.ts";
import { asTheErase, asTheRun, notGraded } from "./running.ts";
import {
  readOwn,
  type Sealed,
  type SealedRun,
  type SealedStudy,
  writeOwn,
} from "./seal.ts";
import { copyAttempts } from "./settle.ts";
import { readStudy } from "./study-file.ts";

/** Why a step over a sealed study was not taken. */
export type StepCode =
  | StoreCode
  | "invalid-study"
  | "blocked"
  | "changed"
  | "route-drift"
  | "graded"
  | "running"
  | "stopped"
  | "damaged"
  | "unrecorded";

/** Why a case lacks a report. */
export interface CaseReason {
  case: string;
  code: string;
  reason: string;
}

/** What a run says of one procedure beside its attempts. */
export interface RunLog {
  instance: string;
  started_at: string;
  finished_at: string;
  /** The reasons that leave no attempt, such as a request that is too large. Those of an attempt are the store's, and their words are kept nowhere: they may quote what expires. */
  reasons: CaseReason[];
  /** Ended attempts whose reservation is still held; `null` when that could not be read. */
  unclosed: number | null;
}

/** Whether the study's attempt responses may be erased without breaking a resumed run. */
function canErase(
  { sealed, store, directory }: SealedStudy,
  nowMs: number,
): Outcome<void, "damaged" | "unfinished"> {
  const graded = readOwn(directory, GRADES_FILE);
  if (!graded.ok) return graded;
  if (graded.value !== null) return ok(undefined);
  const facts = store.facts(nowMs);
  if (hasExpiredWords(facts, sealed.id)) return ok(undefined);
  const logs = readOwn<RunLog[]>(directory, RUN_FILE);
  if (!logs.ok) return logs;
  const open = sealed.runs.flatMap((run) => {
    const attempts = attemptsIn(facts, sealed.id, run.instance);
    const log = logs.value?.find((one) => one.instance === run.instance);
    const left = unfinishedCases(run, attempts, log?.reasons ?? []);
    return left.length === 0 ? [] : [`${run.instance} (${left.length})`];
  });
  return open.length === 0
    ? ok(undefined)
    : failed(
        "unfinished",
        `the study still has unfinished cases: ${open.join(", ")}. Finish running it, grade it, or expire the store before erasing its responses`,
      );
}

/** Erase what the attempts store keeps of the study's frozen responses, once the study is finished, graded or expired and every ended response is settled in the findings store. The rows, their digests and their charges stay, so no request is made twice and the procedure's spend stays counted. How many responses were erased, and whether the write-ahead log was emptied; `walTruncated` is false when another connection kept it from shrinking. */
export function eraseStudy(
  study: SealedStudy,
  host: StudyHost,
): Outcome<
  { erased: number; walTruncated: boolean },
  StoreCode | "unrecorded" | "running" | "graded" | "damaged" | "unfinished"
> {
  return asTheErase(
    study,
    (): Outcome<
      { erased: number; walTruncated: boolean },
      StoreCode | "unrecorded" | "damaged" | "unfinished"
    > => {
      // A response not yet settled in the store would be lost: copy every ended one first.
      const copied = copyEnded(study, host);
      if (!copied.ok) return copied;
      const open = canErase(study, host.now());
      if (!open.ok) return open;
      const path = attemptsPath(host);
      if (!existsSync(path)) return ok({ erased: 0, walTruncated: true });
      const attempts = openAttempts(path);
      if (!attempts.ok) return attempts;
      try {
        return eraseResponses(attempts.value, study.sealed.token);
      } finally {
        closeDatabase(path);
      }
    },
  );
}

/** Build the sealed study again on this host, from its study file and Git, or `only` one case of it. */
export async function rebuildStudy(
  { file, token, plan }: Sealed,
  host: StudyHost,
  only?: CaseName,
  signal?: AbortSignal,
): Promise<Outcome<Ready, StepCode>> {
  const study = readStudy(file);
  if (!study.ok) return study;
  const archive = readArchive(study.value);
  if (!archive.ok) return archive;
  const { selections } = plan;
  const selected = { study: study.value, archive: archive.value, selections };
  const expected = { token, host: plan.host, only };
  const made = await readyStudy(selected, host, expected, signal);
  if (!made.ok) return made;
  const { ready, blockers } = made.value;
  return ready === null
    ? failed(
        "blocked",
        blockers
          .map(({ kind, instance, reason }) =>
            [kind, instance ?? [], reason].flat().join(": "),
          )
          .join("; "),
      )
    : ok(ready);
}

/** The cases of `run` whose evidence is not what was sealed. */
export const changedCases = (
  { cases }: PreparedRun,
  sealed: SealedRun | undefined,
): string[] => {
  const digests = new Map(
    sealed?.cases.map(({ case: name, manifest }) => [name, manifest]),
  );
  return cases
    .filter(
      ({ snapshot }) => digests.get(snapshot.manifest.case) !== snapshot.digest,
    )
    .map(({ snapshot }) => snapshot.manifest.case);
};

/** Why the rebuilt runs are not those that were sealed; `null` when they are. */
function driftIn(
  runs: readonly PreparedRun[],
  sealed: readonly SealedRun[],
): { ok: false; failure: { code: StepCode; reason: string } } | null {
  for (const run of runs) {
    const instance = run.input.instance.id;
    const own = sealed.find((one) => one.instance === instance);
    const changed = changedCases(run, own);
    if (changed.length > 0)
      return failed(
        "changed",
        `${instance}: the evidence of ${changed.join(", ")} is not what was sealed`,
      );
    if (run.digest !== own?.digest)
      return failed(
        "route-drift",
        `${instance}: the model, its price, the limits or the isolation is not what was sealed`,
      );
  }
  return null;
}

/** Where this host keeps the attempts of every study. */
export const attemptsPath = ({ env }: StudyHost): string =>
  join(jigHome(env), "procedures", "attempts.sqlite");

/** Take in what ended attempts left in the attempts store, those of a process that died too. A run may be going on beside this. */
export function copyEnded(
  study: SealedStudy,
  host: StudyHost,
): Outcome<void, StoreCode | "unrecorded"> {
  const path = attemptsPath(host);
  if (!existsSync(path)) return ok(undefined);
  const attempts = openAttempts(path);
  if (!attempts.ok) return attempts;
  recover(attempts.value);
  return copyAttempts(study, attempts.value, false);
}

/** Why a case has no whole pair, in the words of the run, and the arm that has no report. */
function reasonIn({
  case: name,
  check,
  judge,
}: CaseResult): (CaseReason & { arm: Arm })[] {
  const arm = check.ok ? "judge" : "check";
  const outcome = check.ok ? judge : check;
  return outcome.ok ? [] : [{ case: name, arm, ...plainly(outcome.failure) }];
}

const plainly = ({ code, reason }: Pick<CaseReason, "code" | "reason">) => ({
  code,
  reason,
});

/** What `report` adds to the attempts that `run` left. */
function logOf(
  { input }: PreparedRun,
  attempts: Attempts,
  started: number,
  finished: number,
  { cases, unclosed }: RunReport,
): RunLog {
  const { study, instance } = input;
  const attempted = ({ case: name, arm }: CaseReason & { arm: Arm }) =>
    findAttempt(attempts, { study, instance: instance.id, case: name }, arm) !==
    null;
  return {
    instance: instance.id,
    started_at: isoFromMs(started),
    finished_at: isoFromMs(finished),
    reasons: cases
      .flatMap(reasonIn)
      .filter((one) => !attempted(one))
      .map(({ arm: _arm, ...reason }) => reason),
    unclosed,
  };
}

/** Recover the creation time of an unstamped key before its packet is rewritten, ignoring any packet on disk with another digest. */
function legacyCreatedAt(
  directory: string,
  packet: string,
): Outcome<string, "write-failed"> {
  const keyPath = join(directory, KEY_FILE);
  const keyAt = attempt("write-failed", `cannot read ${keyPath}`, () =>
    Math.floor(statSync(keyPath).mtimeMs),
  );
  if (!keyAt.ok) return keyAt;
  const packetPath = join(directory, PACKET_FILE);
  if (!existsSync(packetPath)) return ok(isoFromMs(keyAt.value));
  const onDisk = readOwn<Packet>(directory, PACKET_FILE);
  if (!onDisk.ok) return failed("write-failed", onDisk.failure.reason);
  if (onDisk.value?.digest !== packet) return ok(isoFromMs(keyAt.value));
  const packetAt = attempt("write-failed", `cannot read ${packetPath}`, () =>
    Math.floor(statSync(packetPath).mtimeMs),
  );
  if (!packetAt.ok) return packetAt;
  return ok(isoFromMs(Math.min(keyAt.value, packetAt.value)));
}

/** Snapshot the attempts of `run` so a no-op re-run preserves the earlier completion or stop time. */
function attemptMark({ input }: PreparedRun, attempts: Attempts): string {
  const { study, instance, cases } = input;
  const pick = digestOf(instance.selection ?? null);
  return digestOf(
    cases.flatMap(({ manifest }) =>
      (["check", "judge"] as const).map((arm) => {
        const found = findAttempt(
          attempts,
          { study, instance: instance.id, case: manifest.case },
          arm,
          pick,
        );
        return found === null
          ? null
          : [
              manifest.case,
              arm,
              found.launch,
              found.state,
              found.endedMs,
              found.reason,
            ];
      }),
    ),
  );
}

/** The key that stays beside the packet `made` describes: an unchanged stamped key as is, an unstamped legacy key stamped with its recovered creation time, and otherwise `made` stamped now; any key not kept as is is written first. */
function keepKey(
  directory: string,
  made: PacketKey,
  nowMs: number,
): Outcome<PacketKey, "write-failed"> {
  const existing = readOwn<PacketKey>(directory, KEY_FILE);
  if (!existing.ok) return failed("write-failed", existing.failure.reason);
  const same = existing.value?.packet === made.packet ? existing.value : null;
  if (same?.created_at !== undefined) return ok(same);
  let stamped: PacketKey;
  if (same === null) {
    stamped = { ...made, created_at: isoFromMs(nowMs) };
  } else {
    const createdAt = legacyCreatedAt(directory, made.packet);
    if (!createdAt.ok) return createdAt;
    stamped = { ...same, created_at: createdAt.value };
  }
  const kept = writeOwn(directory, KEY_FILE, stamped);
  if (!kept.ok) return kept;
  return ok(stamped);
}

/** Make the packet from the store again and write it, with the key that stays. The key is written first and under the same lock, so a packet never lies beside an older key; an unchanged stamped key is kept as is, and an unstamped legacy key is migrated before its packet can be rewritten. */
export function writeStudyPacket(
  { store, sealed, record, directory }: SealedStudy,
  nowMs: number,
): Outcome<{ path: string; key: PacketKey }, StoreCode> {
  let key: PacketKey | undefined;
  const path = store.writePacket(sealed.id, nowMs, (facts) => {
    // Under the store's lock, as the grades are written, so no key is put beside grades of another packet.
    const open = notGraded(directory);
    if (!open.ok) return failed("conflict", open.failure.reason);
    const pairs = completePairs(facts, sealed.id, record);
    if (!pairs.ok) return pairs;
    const made = buildPacket(sealed.id, pairs.value);
    const kept = keepKey(directory, made.key, nowMs);
    if (!kept.ok) return kept;
    key = kept.value;
    return ok(`${JSON.stringify(made.packet, null, 2)}\n`);
  });
  if (!path.ok) return path;
  return key === undefined
    ? failed("write-failed", "the packet has no key")
    : ok({ path: path.value, key });
}

export interface ProcedureSummary {
  instance: string;
  cases: number;
  /** Cases with both reports. */
  complete: number;
  /** Whether no case is left that a later run would go on with. */
  ended: boolean;
  /** Ended attempts whose reservation is still held; `null` when that could not be read. */
  unclosed: number | null;
  /** Why the others have fewer. */
  reasons: CaseReason[];
}

export interface RunSummary {
  study: string;
  procedures: ProcedureSummary[];
  /** Where the grader's packet is. */
  packet: string;
}

/** One procedure's run and what is kept of it beside the attempts. */
interface Made {
  log: RunLog;
  report: RunReport;
}

/** What to say of a run that just returned. */
function summaryOf(
  { store, sealed }: SealedStudy,
  run: SealedRun,
  { report, log }: Made,
  complete: PacketKey["cases"],
  nowMs: number,
): ProcedureSummary {
  const { instance, cases } = run;
  const attempts = attemptsIn(store.facts(nowMs), sealed.id, instance);
  return {
    instance,
    cases: cases.length,
    complete: complete.filter((one) => one.instance === instance).length,
    ended: unfinishedCases(run, attempts, log.reasons).length === 0,
    unclosed: report.unclosed,
    reasons: report.cases.flatMap(reasonIn).map(({ arm: _arm, ...why }) => why),
  };
}

/** Make the missing attempts of every procedure, one procedure after the other, and keep what came of each before the next. */
async function makeAttempts(
  study: SealedStudy,
  { runs, runner }: Ready,
  attempts: Attempts,
  host: StudyHost,
  signal?: AbortSignal,
): Promise<Outcome<Made[], StepCode>> {
  const previous = readOwn<RunLog[]>(study.directory, RUN_FILE);
  if (!previous.ok) return previous;
  const logs = new Map(
    (previous.value ?? []).map((log) => [log.instance, log]),
  );
  const made: Made[] = [];
  for (const run of runs) {
    const before = attemptMark(run, attempts);
    const started = host.now();
    const report = await runPrepared(run, {
      attempts,
      runner,
      ...(signal === undefined ? {} : { signal }),
    });
    const after = attemptMark(run, attempts);
    const freshLog = logOf(run, attempts, started, host.now(), report);
    const prior = logs.get(freshLog.instance);
    const unchanged =
      prior !== undefined &&
      before === after &&
      digestOf(prior.reasons) === digestOf(freshLog.reasons);
    const log = unchanged
      ? {
          ...freshLog,
          started_at: prior.started_at,
          finished_at: prior.finished_at,
        }
      : freshLog;
    made.push({ log, report });
    // Keep the earlier logs for procedures this run has yet to reach.
    logs.set(log.instance, log);
    const written = writeOwn(study.directory, RUN_FILE, [...logs.values()]);
    if (!written.ok) return written;
    const copied = copyAttempts(study, attempts, true);
    if (!copied.ok) return copied;
  }
  return ok(made);
}

/** Build the study again for a run, and refuse one whose packet can no longer be made or that is no longer what was sealed. */
async function readyToRun(
  study: SealedStudy,
  attempts: Attempts,
  host: StudyHost,
  signal?: AbortSignal,
): Promise<Outcome<Ready, StepCode>> {
  const { sealed, store } = study;
  recover(attempts);
  const copied = copyAttempts(study, attempts, false);
  if (!copied.ok) return copied;
  if (hasExpiredWords(store.facts(host.now()), sealed.id))
    return failed(
      "expired-text",
      "the words of a report have expired, so no packet can be made of this study and it takes no more attempts",
    );
  const ready = await rebuildStudy(sealed, host, undefined, signal);
  if (!ready.ok) return ready;
  if (signal?.aborted)
    return failed(
      "stopped",
      "the study was stopped before every case was frozen",
    );
  return driftIn(ready.value.runs, sealed.runs) ?? ready;
}

/** Run the study, or take it up where an earlier run left it. */
export const runStudy = (
  study: SealedStudy,
  host: StudyHost,
  signal?: AbortSignal,
): Promise<Outcome<RunSummary, StepCode>> =>
  asTheRun(study, () => runOnce(study, host, signal));

async function runOnce(
  study: SealedStudy,
  host: StudyHost,
  signal?: AbortSignal,
): Promise<Outcome<RunSummary, StepCode>> {
  const { sealed } = study;
  const attempts = openAttempts(attemptsPath(host));
  if (!attempts.ok) return attempts;
  const ready = await readyToRun(study, attempts.value, host, signal);
  if (!ready.ok) return ready;
  const made = await makeAttempts(
    study,
    ready.value,
    attempts.value,
    host,
    signal,
  );
  if (!made.ok) return made;
  const packet = writeStudyPacket(study, host.now());
  if (!packet.ok) return packet;
  const { path, key } = packet.value;
  return ok({
    study: sealed.id,
    packet: path,
    procedures: sealed.runs.flatMap((run) => {
      const own = made.value.find(({ log }) => log.instance === run.instance);
      return own === undefined
        ? []
        : [summaryOf(study, run, own, key.cases, host.now())];
    }),
  });
}

export interface Verification {
  study: string;
  /** Cases whose evidence was built again. */
  manifests: number;
  /** Checks that were run again. */
  checks: number;
  /** What is not what was frozen. */
  different: { instance: string; case: string; what: string }[];
}

/** Run again every check of `run` that completed; those whose report is another one, or is none. Each launch needs the grant, and a stop says nothing of the checks that are left. */
async function recheckRun(
  { sealed, store }: SealedStudy,
  run: PreparedRun,
  { runner }: Ready,
  nowMs: number,
  signal?: AbortSignal,
): Promise<Outcome<Pick<Verification, "checks" | "different">, StepCode>> {
  const facts = store.facts(nowMs);
  const instance = run.input.instance.id;
  const different: Verification["different"] = [];
  let checks = 0;
  for (const { snapshot } of run.cases) {
    const about = { instance, case: snapshot.manifest.case };
    const frozen = settledReport(facts, sealed.id, about, "check");
    if (frozen?.reportDigest == null) continue;
    const authority = authorityStill(run);
    if (!authority.ok) return failed("blocked", authority.failure.reason);
    const again = await runCheck(
      {
        prepared: run,
        runner,
        ...(signal === undefined ? {} : { signal }),
      },
      snapshot,
    );
    if (signal?.aborted)
      return failed(
        "stopped",
        `it was stopped after ${checks} checks of ${instance}, which settles nothing`,
      );
    checks += 1;
    if (!again.ok)
      different.push({
        ...about,
        what: `the check gave no report (${again.failure.code}): ${again.failure.reason}`,
      });
    else if (storedDigest(JSON.parse(again.value.text)) !== frozen.reportDigest)
      different.push({ ...about, what: "the check gave another report" });
  }
  return ok({ checks, different });
}

/** Build every case again and run every completed check again. It records no attempt. */
export async function verifyStudy(
  study: SealedStudy,
  host: StudyHost,
  signal?: AbortSignal,
): Promise<Outcome<Verification, StepCode>> {
  const { sealed } = study;
  // A process that died after its attempt was recorded left a completed check outside the store.
  const copied = copyEnded(study, host);
  if (!copied.ok) return copied;
  const ready = await rebuildStudy(sealed, host, undefined, signal);
  if (!ready.ok) return ready;
  if (signal?.aborted)
    return failed(
      "stopped",
      "the study was stopped before every case was frozen",
    );
  const found: Verification = {
    study: sealed.id,
    manifests: 0,
    checks: 0,
    different: [],
  };
  for (const run of ready.value.runs) {
    const instance = run.input.instance.id;
    const own = sealed.runs.find((one) => one.instance === instance);
    const changed = changedCases(run, own);
    found.manifests += run.cases.length;
    found.different.push(
      ...changed.map((name) => ({
        instance,
        case: name,
        what: "the evidence is not what was sealed",
      })),
    );
    const again = await recheckRun(study, run, ready.value, host.now(), signal);
    if (!again.ok) return again;
    found.checks += again.value.checks;
    found.different.push(...again.value.different);
  }
  return ok(found);
}
