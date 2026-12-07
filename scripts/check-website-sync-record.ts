import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cli } from "../lib/cli.ts";
import { isRecord } from "../lib/record.ts";
import { FAILSAFE_SCHEMA, load } from "../lib/vendor/js-yaml.mjs";

export const RECORD = "website/content-sync.yaml";

class RecordShapeError extends Error {
  constructor(rule: string, cause?: unknown) {
    super(`${RECORD}: ${rule}`, { cause });
  }
}

export function readRecordShape(root: string): {
  commit: string;
  date: string;
} {
  let text: string;
  try {
    text = readFileSync(join(root, RECORD), "utf8");
  } catch (error) {
    throw new RecordShapeError(
      `cannot read the record (${errorReason(error)})`,
      error,
    );
  }
  let doc: unknown;
  try {
    // The writer emits the hash as a plain scalar, which can look numeric.
    doc = load(text, { schema: FAILSAFE_SCHEMA });
  } catch (error) {
    throw new RecordShapeError(`invalid YAML (${errorReason(error)})`, error);
  }
  if (!isRecord(doc)) throw new RecordShapeError("expected a YAML mapping");
  for (const key of Object.keys(doc)) {
    if (key !== "commit" && key !== "date")
      throw new RecordShapeError(`unexpected field ${JSON.stringify(key)}`);
  }
  if (!Object.hasOwn(doc, "commit"))
    throw new RecordShapeError("commit is required");
  if (typeof doc.commit !== "string" || !/^[0-9a-f]{40}$/.test(doc.commit))
    throw new RecordShapeError(
      "commit must be a full 40-character lowercase hexadecimal hash",
    );
  if (!Object.hasOwn(doc, "date"))
    throw new RecordShapeError("date is required");
  if (typeof doc.date !== "string" || !isCalendarDate(doc.date))
    throw new RecordShapeError("date must be a valid YYYY-MM-DD calendar date");
  return { commit: doc.commit, date: doc.date };
}

function errorReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n", 1)[0] ?? "";
}

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return (
    Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value
  );
}

export function checkWebsiteSyncRecord(root: string): number {
  try {
    readRecordShape(root);
    return 0;
  } catch (error) {
    if (!(error instanceof RecordShapeError)) throw error;
    console.error(error.message);
    return 2;
  }
}

if (import.meta.main)
  cli(() => checkWebsiteSyncRecord(join(import.meta.dir, "..")));
