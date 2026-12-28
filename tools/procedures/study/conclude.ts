/** The steps after a run: taking the grades, once, and writing the report. */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { byCodeUnit } from "../../../plugin/shared/code-unit-order.ts";
import {
  attempt,
  failed,
  ok,
  type Outcome,
} from "../../../plugin/shared/outcome.ts";
import { parseMs } from "../../../plugin/shared/time.ts";
import { digestOf } from "../canonical.ts";
import { PACKET_FILE, writeAtomically } from "../store/location.ts";
import type { StoreCode } from "../store/store.ts";
import { copyEnded, type RunLog, writeStudyPacket } from "./execute.ts";
import { GRADES_FILE, GRADES_TEXT_FILE, KEY_FILE, RUN_FILE } from "./files.ts";
import {
  checkGrades,
  type GradesCode,
  type StoredGrades,
  storedGrades,
} from "./grades.ts";
import type { StudyHost } from "./host.ts";
import { renderStudyReport } from "./markdown.ts";
import { type StudyReport, studyReport } from "./model.ts";
import type { Packet, PacketKey } from "./packet.ts";
import { completeCases } from "./pairs.ts";
import { policyOf } from "./prepare.ts";
import { notRunning } from "./running.ts";
import { readOwn, type SealedStudy, writeOwn } from "./seal.ts";
import { readStudy } from "./study-file.ts";
import type { SanitizePolicy } from "../sanitize.ts";

type GradeCode =
  | GradesCode
  | StoreCode
  | "no-packet"
  | "unrecorded"
  | "running"
  | "damaged";

/** Whether `key` is about every complete pair of the study, and no other. */
function isCurrent(
  { sealed, record, store }: SealedStudy,
  key: PacketKey,
  nowMs: number,
): boolean {
  const names = (cases: readonly { instance: string; case: string }[]) =>
    cases.map((one) => `${one.instance}/${one.case}`).sort(byCodeUnit);
  const complete = completeCases(store.facts(nowMs), sealed.id, record);
  return digestOf(names(complete)) === digestOf(names(key.cases));
}

/** Take `raw` as the grades of the study's packet, while no run adds to it. The first stand. */
export function gradeStudy(
  study: SealedStudy,
  raw: unknown,
  host: StudyHost,
): Outcome<{ study: string; created: boolean }, GradeCode> {
  // Before the copy too: a run that dies after it would leave a pair behind unseen.
  const free = notRunning(study.directory);
  if (!free.ok) return free;
  const copied = copyEnded(study, host);
  return copied.ok
    ? study.store.exclusively(() => {
        const file = readStudy(study.sealed.file);
        if (!file.ok) return failed("damaged", file.failure.reason);
        return takeGrades(study, raw, host.now(), policyOf(file.value, host));
      })
    : copied;
}

/** When the packet that `key` belongs to was made. Expiry removes `packet.json` while its key stays, so a saved copy can still be graded. */
function packetCreatedAt(
  directory: string,
  key: PacketKey,
): Outcome<number, "damaged"> {
  const recorded =
    key.created_at === undefined ? null : parseMs(key.created_at);
  if (recorded !== null && !Number.isFinite(recorded))
    return failed(
      "damaged",
      `${join(directory, KEY_FILE)} does not record a valid packet creation time`,
    );
  const path = join(directory, PACKET_FILE);
  if (existsSync(path)) {
    const onDisk = readOwn<Packet>(directory, PACKET_FILE);
    if (!onDisk.ok) return onDisk;
    if (onDisk.value?.digest !== key.packet)
      return failed(
        "damaged",
        `${path} does not match ${join(directory, KEY_FILE)}; run \`report\` to finish writing the packet`,
      );
    const stat = attempt(
      "damaged",
      `${path} is not a packet that can be read`,
      () => Math.floor(statSync(path).mtimeMs),
    );
    if (!stat.ok) return stat;
    // The key records the wall clock while the file carries the kernel's coarse mtime.
    return ok(recorded === null ? stat.value : Math.min(recorded, stat.value));
  }
  if (recorded !== null) return ok(recorded);
  const keyPath = join(directory, KEY_FILE);
  return attempt(
    "damaged",
    `${keyPath} is not a packet key that can be read`,
    () => Math.floor(statSync(keyPath).mtimeMs),
  );
}

function takeGrades(
  study: SealedStudy,
  raw: unknown,
  nowMs: number,
  policy: SanitizePolicy,
): Outcome<{ study: string; created: boolean }, GradeCode> {
  const { sealed, directory } = study;
  const free = notRunning(directory);
  if (!free.ok) return free;
  const key = readOwn<PacketKey>(directory, KEY_FILE);
  if (!key.ok) return key;
  if (key.value === null)
    return failed("no-packet", "the study has no packet yet: run it first");
  const { grader } = sealed.plan.study;
  const packetAt = packetCreatedAt(directory, key.value);
  if (!packetAt.ok) return packetAt;
  const grades = checkGrades(
    raw,
    key.value,
    grader ?? "",
    nowMs,
    packetAt.value,
  );
  if (!grades.ok) return grades;
  const stored = storedGrades(grades.value, policy);
  const held = readOwn<StoredGrades>(directory, GRADES_FILE);
  if (!held.ok) return held;
  if (held.value !== null)
    return held.value.digest === stored.grades.digest
      ? ok({ study: sealed.id, created: false })
      : failed(
          "conflict",
          "the study is graded already, and the first grades stand",
        );
  if (!isCurrent(study, key.value, nowMs))
    return failed(
      "other-packet",
      "a run completed more pairs after this packet was made: `report` makes the packet again, and that one is graded",
    );
  const texts = writeOwn(directory, GRADES_TEXT_FILE, stored.texts);
  if (!texts.ok) return texts;
  const written = writeOwn(directory, GRADES_FILE, stored.grades);
  return written.ok ? ok({ study: sealed.id, created: true }) : written;
}

export interface WrittenReport {
  model: StudyReport;
  paths: { json: string; markdown: string };
}

type ReportCode = StoreCode | "damaged" | "unrecorded";

/** Take in what a run that was cut short left in the attempts store, and, until the study is graded, make the packet of what it has now when its words are still there. */
function catchUp(
  study: SealedStudy,
  host: StudyHost,
  graded: boolean,
): Outcome<void, ReportCode> {
  const copied = copyEnded(study, host);
  if (!copied.ok) return copied;
  const { store, sealed, record } = study;
  const complete = completeCases(store.facts(host.now()), sealed.id, record);
  if (graded || complete.length === 0) return ok(undefined);
  const packet = writeStudyPacket(study, host.now());
  return packet.ok || packet.failure.code === "expired-text"
    ? ok(undefined)
    : packet;
}

/** Write `report.json` and `report.md` in the study's own directory, from one model. */
export function reportStudy(
  study: SealedStudy,
  host: StudyHost,
): Outcome<WrittenReport, ReportCode> {
  const { sealed, record, store, directory } = study;
  const logs = readOwn<RunLog[]>(directory, RUN_FILE);
  if (!logs.ok) return logs;
  const grades = readOwn<StoredGrades>(directory, GRADES_FILE);
  if (!grades.ok) return grades;
  const caught = catchUp(study, host, grades.value !== null);
  if (!caught.ok) return caught;
  const key = readOwn<PacketKey>(directory, KEY_FILE);
  if (!key.ok) return key;
  const nowMs = host.now();
  const model = studyReport({
    sealed,
    facts: store.facts(nowMs),
    cases: record.cases,
    logs: logs.value ?? [],
    key: key.value,
    grades: grades.value,
    packet: existsSync(join(directory, PACKET_FILE)),
    nowMs,
  });
  const json = writeOwn(directory, "report.json", model);
  if (!json.ok) return json;
  const markdown = writeAtomically(
    directory,
    "report.md",
    renderStudyReport(model),
  );
  return markdown.ok
    ? ok({
        model,
        paths: {
          json: join(directory, "report.json"),
          markdown: join(directory, "report.md"),
        },
      })
    : markdown;
}
