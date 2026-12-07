import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { LineSnapshot } from "../../dispatch/lib/dashboard-contract.ts";
import { currentMs } from "../../shared/time.ts";
import {
  LATEST_LINE_KEY,
  LINE_PART_CAPABILITY,
  LINE_PART_KIND,
  LINE_PART_LIMIT,
  LINE_PART_UNITS,
  REPORT_BYTES,
  type ReportRecord,
} from "../core/host-wire.ts";

type LineRecord = Omit<ReportRecord, "revision">;

export function* lineRecords(line: LineSnapshot): Iterable<LineRecord> {
  const { runId, startedAt, finishedAt, plugin, exitStatus } = line;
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
  capabilities: readonly string[] | undefined,
  approved: ReadonlySet<string>,
) {
  const acceptsParts = capabilities?.includes(LINE_PART_CAPABILITY) === true;
  if (!acceptsParts)
    outbox
      .query("DELETE FROM report_records WHERE kind = ?")
      .run(LINE_PART_KIND);
  // An older host may have staged an oversized line that the hub now
  // refuses. Remove the generation so it cannot block later revisions.
  outbox
    .query(`DELETE FROM report_records WHERE kind = ? AND
    repository IN (SELECT repository FROM report_records WHERE
      kind = ? AND key = ? AND json_extract(body, '$.count') > ?)`)
    .run(LINE_PART_KIND, LINE_PART_KIND, LATEST_LINE_KEY, LINE_PART_LIMIT);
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
