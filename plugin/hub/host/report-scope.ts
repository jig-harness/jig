import { isRecord, isStringArray } from "../../shared/guards.ts";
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

/** Whether a hello proved support, or an offline upgrade still leaves it unknown. */
type ReportCapabilities = Readonly<Record<string, boolean | null>>;
const CAPABILITY_NAMES = [
  LINE_PART_CAPABILITY,
  DRIVE_POLLS_CAPABILITY,
] as const;

export type ReportSession =
  | ReportHello
  | { offlineRepositories: readonly string[] };

// A queued kind proves support; its absence during an offline upgrade does not
// prove refusal. Preserve that distinction until the next hello answers it.
export const REPORT_CAPABILITIES_MIGRATION = `ALTER TABLE report_state ADD COLUMN capabilities TEXT NOT NULL DEFAULT '{}';
        UPDATE report_state SET capabilities = json_object(
          '${LINE_PART_CAPABILITY}',
          CASE WHEN EXISTS (SELECT 1 FROM report_records WHERE kind = '${LINE_PART_KIND}')
            THEN json('true') ELSE json('null') END,
          '${DRIVE_POLLS_CAPABILITY}',
          CASE WHEN EXISTS (SELECT 1 FROM report_records WHERE kind = '${DRIVE_POLLS_KIND}')
            THEN json('true') ELSE json('null') END
        );`;

function storedNames(json: string | undefined): string[] {
  const names: unknown = JSON.parse(json ?? "[]");
  return isStringArray(names) ? names : [];
}

function storedCapabilities(json: string | undefined): ReportCapabilities {
  const value: unknown = JSON.parse(json ?? "{}");
  const stored = isRecord(value) ? value : {};
  return Object.fromEntries(
    CAPABILITY_NAMES.map((name) => {
      const state = stored[name];
      return [name, state === true ? true : state === false ? false : null];
    }),
  );
}

function helloCapabilities(
  capabilities: readonly string[] | undefined,
): ReportCapabilities {
  return Object.fromEntries(
    CAPABILITY_NAMES.map((name) => [
      name,
      capabilities?.includes(name) === true,
    ]),
  );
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
      capabilities: helloCapabilities(session.capabilities),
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
    capabilities: storedCapabilities(previous?.capabilities),
    acknowledgement: previous?.acknowledgement ?? 0,
    receivedHello: false,
    hubReset: false,
  };
}
