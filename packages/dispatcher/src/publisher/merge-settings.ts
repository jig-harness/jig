import { isAbsolute, resolve } from "node:path";
import {
  fail,
  type OwnerFiles,
  ownerFiles,
  SettingsProblem,
} from "./owner-files.ts";

interface DashboardSettings {
  readonly dashboardOrigin: string;
  /** The private state of the browser that holds the dashboard session here.
   * Missing when the operator states that no browser on this host holds one
   * (`"browserState": "none"`). */
  readonly browserState?: string;
}

/** A host that sends merges: it holds the merge tokens and the front's secret. */
export interface SendingMerge extends DashboardSettings {
  readonly send: true;
  readonly identity: "app" | "publisher";
  /** For each owner of the publisher's repositories, the file with the token
   * that merges there and nowhere else: the merge App's for that owner's
   * installation, or with identity `publisher` the only owner's publisher
   * token. */
  readonly tokenFiles: OwnerFiles;
  readonly frontSecretFile: string;
}

/** A host that only runs agents. It holds no merge credential and reports
 * only that its agents can reach neither the dashboard nor its session. */
export interface ReportingMerge extends DashboardSettings {
  readonly send: false;
}

export type MergeSettings = SendingMerge | ReportingMerge;

/** The merge token file of each owner, given their `publisher` files. */
function mergeFiles(
  identity: SendingMerge["identity"],
  named: { readonly tokenFile: unknown; readonly tokenFiles: unknown },
  publisher: OwnerFiles,
): OwnerFiles {
  const owners = Object.keys(publisher);
  if (identity === "publisher") {
    if (named.tokenFile !== undefined || named.tokenFiles !== undefined)
      throw new SettingsProblem(
        "A separate token file is required only for the merge App",
      );
    if (owners.length !== 1)
      return fail(
        `merge.identity: publisher serves one owner, not ${owners.join(" and ")}`,
      );
    return publisher;
  }
  const files = ownerFiles(named, owners, "merge.");
  const publishing = Object.values(publisher).map((file) => resolve(file));
  const reused = owners.find((owner) =>
    publishing.includes(resolve(files[owner] ?? "")),
  );
  if (reused !== undefined)
    return fail(
      `merge.tokenFiles: ${reused} has the token file of a publisher`,
    );
  return files;
}

function dashboardOf(
  dashboardOrigin: unknown,
  browserState: unknown,
): DashboardSettings {
  if (
    typeof browserState !== "string" ||
    (browserState !== "none" && !isAbsolute(browserState))
  )
    throw new SettingsProblem(
      'merge.browserState: the browser\'s private state path, or "none" when no browser on this host holds a dashboard session',
    );
  const origin =
    typeof dashboardOrigin === "string" ? URL.parse(dashboardOrigin) : null;
  if (origin?.protocol !== "https:" || origin.href !== `${origin.origin}/`)
    throw new SettingsProblem(
      "The merge settings need an HTTPS dashboard origin",
    );
  return {
    dashboardOrigin: origin.origin,
    ...(browserState === "none" ? {} : { browserState }),
  };
}

/** `"send": false` takes only the dashboard's origin and browser state. */
function reporting(
  fields: Record<string, unknown>,
  dashboardOrigin: unknown,
  browserState: unknown,
): ReportingMerge {
  const named = Object.keys(fields).filter(
    (name) => fields[name] !== undefined,
  );
  if (named.length)
    throw new SettingsProblem(
      `merge: a host with "send": false holds no merge credential; remove ${named.join(" and ")}`,
    );
  return { send: false, ...dashboardOf(dashboardOrigin, browserState) };
}

export function mergeSettings(
  value: unknown,
  publisher: OwnerFiles,
): MergeSettings | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new SettingsProblem("The merge settings must be an object");
  const {
    send = true,
    identity,
    tokenFile,
    tokenFiles,
    dashboardOrigin,
    browserState,
    frontSecretFile,
    ...unknown
  } = value as Record<string, unknown>;
  if (Object.keys(unknown).length || typeof send !== "boolean")
    throw new SettingsProblem(
      "The merge settings take send, identity, tokenFiles, dashboardOrigin, browserState and frontSecretFile",
    );
  if (!send)
    return reporting(
      { identity, tokenFile, tokenFiles, frontSecretFile },
      dashboardOrigin,
      browserState,
    );
  const kind = identity ?? "app";
  if (
    (kind !== "app" && kind !== "publisher") ||
    typeof frontSecretFile !== "string" ||
    !isAbsolute(frontSecretFile)
  )
    throw new SettingsProblem(
      "The merge settings need an identity, an origin and private state paths",
    );
  const dashboard = dashboardOf(dashboardOrigin, browserState);
  const files = mergeFiles(kind, { tokenFile, tokenFiles }, publisher);
  return {
    send: true,
    identity: kind,
    ...dashboard,
    frontSecretFile,
    tokenFiles: files,
  };
}
