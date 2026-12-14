import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cli } from "../lib/cli.ts";
import { isRecord } from "../lib/record.ts";
import { FAILSAFE_SCHEMA, load } from "../lib/vendor/js-yaml.mjs";
import { isCalendarDate } from "../plugin/shared/time.ts";

export const RECORD = "website/content-sync.yaml";

class RecordShapeError extends Error {
  constructor(rule: string, cause?: unknown) {
    super(`${RECORD}: ${rule}`, { cause });
  }
}

class RecordReadError extends RecordShapeError {}

export function readRecordShape(root: string): {
  commit: string;
  date: string;
} {
  const text = readRecordText(join(root, RECORD));
  let doc: unknown;
  try {
    // The writer emits the hash as a plain scalar, which can look numeric.
    // A valid record is a single mapping whose values are scalars. Count
    // collection nodes while parsing so a collection used as a mapping key is
    // rejected before js-yaml can coerce it to a string.
    let collections = 0;
    doc = load(text, {
      schema: FAILSAFE_SCHEMA,
      listener(event, state) {
        if (
          event === "close" &&
          (state.kind === "mapping" || state.kind === "sequence")
        )
          collections++;
      },
    });
    if (collections > 1)
      throw new RecordShapeError("non-scalar mapping keys are not allowed");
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

function readRecordText(path: string): string {
  try {
    if (lstatSync(path).isFile()) return readFileSync(path, "utf8");
  } catch (error) {
    throw new RecordReadError(
      `cannot read the record (${errorReason(error)})`,
      error,
    );
  }
  throw new RecordReadError(
    "cannot read the record (the record must be a regular file)",
  );
}

function errorReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n", 1)[0] ?? "";
}

export function checkWebsiteSyncRecord(root: string): number {
  try {
    readRecordShape(root);
    return 0;
  } catch (error) {
    if (!(error instanceof RecordShapeError)) throw error;
    console.error(error.message);
    return error instanceof RecordReadError ? 2 : 1;
  }
}

if (import.meta.main) cli(() => checkWebsiteSyncRecord(process.cwd()));
