// Scope: the history of exports: who began one, when, with which token and of
// which collections. It keeps nothing of what was exported.
import type { ExportCollection } from "@jig/protocol/hub-export";
import { sql } from "drizzle-orm/sql";
import { changed, type Queries, readQuery, safeInteger } from "./connection.ts";
import { insertEvent, storedBody } from "./enrollment-records.ts";
import type { RecoveryMutation } from "./recovered.ts";

export interface StoredExport {
  readonly version: 1;
  readonly exportId: string;
  readonly principalId: string;
  readonly tokenId: string;
  readonly collections: readonly ExportCollection[];
  readonly startedAtMs: number;
}

/** The newest ones that one answer lists. */
const LISTED = 200;

export function exportOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
) {
  return {
    recordExport: (begun: Omit<StoredExport, "version" | "startedAtMs">) =>
      mutate("directory", [], (tx) => {
        const startedAtMs = safeInteger(now(), "Hub clock");
        const { exportId, principalId } = begun;
        const body: StoredExport = { version: 1, ...begun, startedAtMs };
        insertEvent(tx, "export", exportId, 1, principalId, startedAtMs, body);
        return changed;
      }),
    /** The newest first. */
    exports: () =>
      readQuery(() =>
        read
          .all<{ body: string }>(
            sql`SELECT body FROM event_record WHERE p='directory' AND family='export'
              ORDER BY occurred_ms DESC,entity LIMIT ${LISTED}`,
          )
          .map(({ body }) => storedBody<StoredExport>(body, "export")),
      ),
  };
}
