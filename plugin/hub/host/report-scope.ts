import { isStringArray } from "../../shared/guards.ts";
import {
  DRIVE_POLLS_CAPABILITY,
  DRIVE_POLLS_KIND,
  LINE_PART_CAPABILITY,
  LINE_PART_KIND,
} from "../core/host-wire.ts";

interface ReportHello {
  knownIncarnation: boolean;
  acknowledgement: number;
  repositories: readonly string[];
  /** What the hub's `hello` answer said it accepts; a kind it does not name is never sent. */
  capabilities?: readonly string[];
}

export interface ReportState {
  incarnation: string;
  revision: number;
  acknowledgement: number;
  scope: string;
  capabilities: string;
}

export type ReportSession =
  | ReportHello
  | { offlineRepositories: readonly string[] };

// Preserve the wire formats already present when upgrading during an outage.
export const REPORT_CAPABILITIES_MIGRATION = `ALTER TABLE report_state ADD COLUMN capabilities TEXT NOT NULL DEFAULT '[]';
        UPDATE report_state SET capabilities = (
          SELECT json_group_array(capability) FROM (
            SELECT '${LINE_PART_CAPABILITY}' AS capability
            WHERE EXISTS (SELECT 1 FROM report_records WHERE kind = '${LINE_PART_KIND}')
            UNION ALL SELECT '${DRIVE_POLLS_CAPABILITY}'
            WHERE EXISTS (SELECT 1 FROM report_records WHERE kind = '${DRIVE_POLLS_KIND}')
          )
        );`;

function storedNames(json: string | undefined): string[] {
  const names: unknown = JSON.parse(json ?? "[]");
  return isStringArray(names) ? names : [];
}

export function reportScope(
  session: ReportSession,
  previous: ReportState | undefined,
) {
  if ("knownIncarnation" in session) {
    const repositories = [
      ...new Set(session.repositories.map((repo) => repo.toLowerCase())),
    ].sort((left, right) => left.localeCompare(right));
    return {
      scope: JSON.stringify(repositories),
      approved: new Set(repositories),
      capabilities: session.capabilities ?? [],
      acknowledgement: session.knownIncarnation ? session.acknowledgement : 0,
      receivedHello: true,
      hubReset: !session.knownIncarnation,
    };
  }
  // Keep the last approved scope on disk, but stage only repositories
  // still configured for reporting when there is no fresh hello.
  const scope = previous?.scope ?? "[]";
  const configured = new Set(
    session.offlineRepositories.map((repo) => repo.toLowerCase()),
  );
  return {
    scope,
    approved: new Set(
      storedNames(scope).filter((repo) => configured.has(repo)),
    ),
    capabilities: storedNames(previous?.capabilities),
    acknowledgement: previous?.acknowledgement ?? 0,
    receivedHello: false,
    hubReset: false,
  };
}
