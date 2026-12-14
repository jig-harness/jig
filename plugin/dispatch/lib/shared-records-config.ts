/**
 * Resolves and opens `SharedRecords` for standalone dispatcher commands
 * (`run.ts`, `attach.ts`, `clear.ts`, `marker.ts`) using an explicit medium or
 * the machine file's `records.shared` value (defaulting to `"forge"` when no
 * machine file exists).
 */
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  isSharedMedium,
  SHARED_MEDIA,
  type SharedMedium,
  type SharedRecords,
} from "../../shared/records/shared.ts";
import {
  type OpenSharedRecordsCode,
  openSharedRecords,
  type SharedRecordsOptions,
} from "../../shared/records/shared-factory.ts";
import { type MachineConfigCode, readMachineConfig } from "./machine-config.ts";

export type ConfiguredSharedRecordsCode =
  | OpenSharedRecordsCode
  | MachineConfigCode;

/** Resolve `records.shared` before making any forge call: explicit value or machine file, defaulting to `"forge"`. */
export function resolveConfiguredSharedMedium(
  medium?: unknown,
): Outcome<SharedMedium, ConfiguredSharedRecordsCode> {
  if (medium !== undefined) {
    const chosen: unknown = medium === null ? "forge" : medium;
    return isSharedMedium(chosen)
      ? ok(chosen)
      : failed(
          "unknown-medium",
          `records.shared must be one of ${SHARED_MEDIA.join(", ")}: ${String(chosen)}`,
        );
  }
  const config = readMachineConfig();
  if (!config.ok) return failed(config.failure.code, config.failure.reason);
  return ok(config.value?.sharedRecords ?? "forge");
}

/** Open `SharedRecords` for `medium`, or for the machine file's `records.shared` when omitted. */
export function openConfiguredSharedRecords(
  options: SharedRecordsOptions,
  medium?: unknown,
): Outcome<SharedRecords, ConfiguredSharedRecordsCode> {
  const resolved = resolveConfiguredSharedMedium(medium);
  if (!resolved.ok) return resolved;
  return openSharedRecords(resolved.value, options);
}

/**
 * Resolve `records.shared` first (failing before any forge call), then read
 * the login via `readLogin` and open `SharedRecords` through the factory.
 */
export async function openConfiguredSharedRecordsWithLogin(
  readLogin: () => Promise<string | null>,
  options: Omit<SharedRecordsOptions, "login"> = {},
  medium?: unknown,
): Promise<Outcome<SharedRecords, ConfiguredSharedRecordsCode>> {
  const resolved = resolveConfiguredSharedMedium(medium);
  if (!resolved.ok) return resolved;
  const login = await readLogin();
  return openSharedRecords(resolved.value, { ...options, login });
}
