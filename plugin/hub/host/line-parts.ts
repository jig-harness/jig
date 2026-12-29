import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type {
  HostCapacity,
  LineSnapshot,
} from "../../dispatch/lib/dashboard-contract.ts";
import { currentMs } from "../../shared/time.ts";
import {
  LATEST_LINE_KEY,
  LINE_PART_KIND,
  LINE_PART_LIMIT,
  LINE_PART_UNITS,
  REPORT_BYTES,
  type ReportRecord,
} from "../core/host-wire.ts";

type LineRecord = Omit<ReportRecord, "revision">;

/** The host's sessions and slots across its accounts, for the hub's fleet viewers. */
function hostCapacity(line: LineSnapshot): HostCapacity {
  const sum = (figure: "held" | "cap") =>
    line.accounts.reduce((total, account) => total + account[figure], 0);
  return { busy: sum("held"), slots: sum("cap") };
}

export function* lineRecords(line: LineSnapshot): Iterable<LineRecord> {
  const { runId, startedAt, finishedAt, plugin, exitStatus } = line;
  const capacity = hostCapacity(line);
  for (const repo of line.repos) {
    const repository = repo.slug ?? repo.lastSlug;
    if (repository === undefined) continue;
    const scoped = <T extends { repo: string }>(rows: readonly T[] = []) =>
      rows.filter((entry) => entry.repo === repository);
    yield {
      repository,
      kind: "line",
      key: LATEST_LINE_KEY,
      generation: 0,
      body: {
        runId,
        startedAt,
        finishedAt,
        plugin,
        exitStatus,
        repo,
        sessions: scoped(line.sessions),
        needs: scoped(line.needs),
        queue: scoped(line.queue),
        ready: scoped(line.ready),
        carried: scoped(line.carried),
        parks: scoped(line.parks),
        settled: scoped(line.settled),
        answeredHolds: scoped(line.answeredHolds),
        ...(line.work === undefined ? {} : { work: scoped(line.work) }),
        capacity,
      },
    };
  }
}

/** Split serialized JSON without splitting a surrogate pair. The manifest
 * follows the parts so a hub can leave the prior line visible until then. */
function lineParts(
  record: ReportRecord,
  incarnation: string,
): { parts: LineRecord[]; manifest: LineRecord } | null {
  const page = JSON.stringify({ incarnation, records: [record] });
  if (Buffer.byteLength(page) <= REPORT_BYTES) return null;
  const { repository, revision: generation } = record;
  const header = { repository, kind: LINE_PART_KIND, generation };
  const json = JSON.stringify(record.body);
  const parts: LineRecord[] = [];
  let start = 0;
  while (start < json.length) {
    if (parts.length === LINE_PART_LIMIT) return null;
    let end = Math.min(start + LINE_PART_UNITS, json.length);
    const last = json.charCodeAt(end - 1);
    if (end < json.length && last >= 0xd800 && last <= 0xdbff) end--;
    parts.push({
      ...header,
      key: `${generation}:${parts.length}`,
      body: { chunk: json.slice(start, end) },
    });
    start = end;
  }
  return {
    parts,
    manifest: {
      ...header,
      key: LATEST_LINE_KEY,
      body: {
        count: parts.length,
        digest: createHash("sha256").update(json).digest("hex"),
      },
    },
  };
}

/** Stage live observations while holding the report outbox transaction.
 * A new line waits until the previous manifest has been acknowledged. */
export function observedReportStager(
  outbox: Database,
  incarnation: string,
  acknowledgement: number,
  acceptsParts: boolean,
  approved: ReadonlySet<string>,
) {
  if (!acceptsParts)
    outbox
      .query("DELETE FROM report_records WHERE kind = ?")
      .run(LINE_PART_KIND);
  const manifestRow = outbox.query<
    { revision: number; body: string },
    [string, string, string]
  >(
    "SELECT revision, body FROM report_records WHERE repository = ? AND kind = ? AND key = ?",
  );
  const remove = outbox.query(
    "DELETE FROM report_records WHERE repository = ? AND kind = ?",
  );
  const refresh = outbox.query(
    "UPDATE report_records SET observed_at = ? WHERE repository = ? AND kind = ?",
  );
  const seen = new Set<string>();
  return (
    record: LineRecord,
    revision: number,
    remember: (record: LineRecord) => void,
  ) => {
    if (record.kind !== "line" || !acceptsParts) {
      remember(record);
      return;
    }
    const repository = record.repository.toLowerCase();
    if (!approved.has(repository) || seen.has(repository)) return;
    seen.add(repository);
    const previous = manifestRow.get(
      repository,
      LINE_PART_KIND,
      LATEST_LINE_KEY,
    );
    if (previous && previous.revision > acknowledgement) return;
    const divided = lineParts({ ...record, repository, revision }, incarnation);
    if (divided === null) {
      remove.run(repository, LINE_PART_KIND);
      remember(record);
      return;
    }
    const { parts, manifest } = divided;
    if (previous?.body === JSON.stringify(manifest.body)) {
      refresh.run(currentMs(), repository, LINE_PART_KIND);
      return;
    }
    remove.run(repository, LINE_PART_KIND);
    remove.run(repository, "line");
    for (const part of parts) remember(part);
    remember(manifest);
  };
}

/** A line generation the hub acknowledged and refused, as a host acts on it. */
export interface RefusedLine {
  readonly repository: string;
  readonly generation: number;
}

function refusedLine(entry: unknown): RefusedLine | null {
  if (typeof entry !== "object" || entry === null) return null;
  const { repository, generation } = entry as Record<string, unknown>;
  return typeof repository === "string" &&
    typeof generation === "number" &&
    Number.isSafeInteger(generation) &&
    generation > 0
    ? { repository: repository.toLowerCase(), generation }
    : null;
}

/**
 * The refused line generations a report answer names: none when it carries no
 * list, and null when its list or an entry of it does not read, which leaves
 * the page unacknowledged.
 */
export function refusedLines(value: unknown): RefusedLine[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const lines = value.map(refusedLine);
  return lines.every((line) => line !== null) ? lines : null;
}

/**
 * Drop the parts and manifest of each generation the hub refused, so the
 * next staging finds no manifest for the line and stages it again under a
 * new generation.
 */
export function forgetRefusedLines(
  outbox: Database,
  refused: readonly RefusedLine[],
): void {
  const forget = outbox.query(
    "DELETE FROM report_records WHERE repository = ? AND kind = ? AND generation = ?",
  );
  for (const { repository, generation } of refused)
    forget.run(repository, LINE_PART_KIND, generation);
}

/**
 * Drop each split line whose manifest the hub's `hello` acknowledges above
 * `answered`, the last acknowledgement whose answer the host acted on. That
 * answer was lost and may have refused the generation, so the line is staged
 * again.
 */
export function forgetUnansweredLines(
  outbox: Database,
  answered: number,
  acknowledgement: number,
): void {
  outbox
    .query(
      `DELETE FROM report_records WHERE kind = ?1 AND (repository, generation) IN
        (SELECT repository, generation FROM report_records
          WHERE kind = ?1 AND key = ?2 AND revision > ?3 AND revision <= ?4)`,
    )
    .run(LINE_PART_KIND, LATEST_LINE_KEY, answered, acknowledgement);
}
