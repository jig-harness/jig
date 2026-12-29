// Scope: the settings of a Hub as an export may tell them. A setting appears
// with its value only when it is listed here as harmless. Every other one that
// the file has, a secret's file and any path among them, appears by its name.
import { DEFAULT_PUSH_TERM_DAYS } from "@jig/protocol/web-push";
import { DEFAULT_RUN_OUT_HOURS } from "./run-out-watch.ts";

type Value = string | number | boolean | readonly string[];
export type SettingRow =
  | {
      readonly name: string;
      readonly value: Value;
      readonly source: "file" | "default";
    }
  | {
      readonly name: string;
      readonly source: "file";
      readonly withheld: true;
    };

/** The settings with a harmless value. */
const TOLD: ReadonlySet<string> = new Set([
  "instanceId",
  "generation",
  "authMode",
  "dashboardOrigin",
  "shutdownMs",
  "expectedPackageDigest",
  "compatiblePackageDigests",
  "expectedManifestDigest",
  "expectedRelayDigest",
  "dashboardApprovalHosts",
  "agentQuestions",
  "serviceWorker",
  "pushFrontTermDays",
  "runOutWarning.diskHours",
  "runOutWarning.accountHours",
  "oidc.issuer",
  "oidc.clientId",
  "oidc.scopes",
  "oidc.endpointHosts",
  "oidc.groupClaim",
]);
/** The settings whose fields are told one by one. */
const OPENED: ReadonlySet<string> = new Set(["oidc", "runOutWarning"]);

/** Whether the Hub of this file takes sign-ins from a front. */
export const trustsFrontIn = (file: Readonly<Record<string, unknown>>) =>
  "authMode" in file && file.authMode !== "hub";

/** The defaults as the Hub of this file uses them. */
const defaultsOf = (
  file: Readonly<Record<string, unknown>>,
): Readonly<Record<string, Value>> => ({
  dashboardApprovalHosts: [],
  agentQuestions: false,
  serviceWorker: true,
  // Without a front no device has a term.
  pushFrontTermDays: trustsFrontIn(file) ? DEFAULT_PUSH_TERM_DAYS : 0,
  "runOutWarning.diskHours": DEFAULT_RUN_OUT_HOURS.diskHours,
  "runOutWarning.accountHours": DEFAULT_RUN_OUT_HOURS.accountHours,
});

const isValue = (value: unknown): value is Value =>
  ["string", "number", "boolean"].includes(typeof value) ||
  (Array.isArray(value) && value.every((one) => typeof one === "string"));

/** One row for each setting of the file, and for each default it leaves. */
export function settingRows(
  file: Readonly<Record<string, unknown>>,
): readonly SettingRow[] {
  const written = Object.entries(file).flatMap(([name, value]) =>
    OPENED.has(name) && typeof value === "object" && value !== null
      ? Object.entries(value).map(([field, held]): [string, unknown] => [
          `${name}.${field}`,
          held,
        ])
      : [[name, value] as [string, unknown]],
  );
  const names = new Set(written.map(([name]) => name));
  return [
    ...written.map(
      ([name, value]): SettingRow =>
        TOLD.has(name) && isValue(value)
          ? { name, value, source: "file" }
          : { name, source: "file", withheld: true },
    ),
    ...Object.entries(defaultsOf(file))
      .filter(([name]) => !names.has(name))
      .map(([name, value]): SettingRow => ({ name, value, source: "default" })),
  ].toSorted((a, b) => (a.name < b.name ? -1 : 1));
}
