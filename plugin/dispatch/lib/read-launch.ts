/** Read one launch without creating or migrating dispatcher state. */
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  isLaunchRecord,
  type LaunchRecord,
  type LaunchRow,
} from "./launches.ts";
import { matchesLaunchIdentity } from "./launch-identity.ts";
import { readOnlyStateDb } from "./state.ts";

export function readLaunch(
  id: string,
  root?: string,
): Outcome<LaunchRecord | null> {
  const opened = readOnlyStateDb(root);
  if (!opened.ok) return opened;
  if (opened.value === null) return ok(null);
  const { db } = opened.value;
  try {
    const row = db
      .query<LaunchRow, [string]>("SELECT * FROM launches WHERE id = ?")
      .get(id);
    if (row === null) return ok(null);
    const record: unknown = JSON.parse(row.record);
    if (!isLaunchRecord(record))
      return failed(
        "launch-unreadable",
        "the dispatch launch record is invalid",
      );
    return matchesLaunchIdentity(row, record)
      ? ok(record)
      : failed(
          "launch-unreadable",
          "the dispatch launch record's indexed identity does not match",
        );
  } catch (error) {
    return failed(
      "launch-unreadable",
      "the dispatch launch record could not be read",
      error,
    );
  } finally {
    db.close();
  }
}
