/**
 * The Linear adapter's own settings, read from `issue_tracker.linear`:
 *
 *   issue_tracker:
 *     linear:
 *       app:                       # the host's user file only
 *         client_id: op://vault/linear-app/client-id
 *         client_secret: op://vault/linear-app/client-secret
 *
 * `app` names a Linear OAuth application whose client-credentials token the
 * adapter reads on beside the personal key (`linear-routed-transport.ts`).
 * Both values are credential references, resolved through the machine
 * file's `credential_command` only when a token must be obtained; a
 * repository's file refuses them (`USER_ONLY` in `shared/config-layers.ts`).
 */

import { maskCredentialShapes } from "../../../../../shared/credentials.ts";
import { isRecord } from "../../../../../shared/guards.ts";
import { TrackerConfigError } from "./config-error.ts";

/** A Linear application's credential references, as configured. */
export interface LinearAppSettings {
  /** The reference that resolves to the application's client id. */
  readonly clientId: string;
  /** The reference that resolves to the application's client secret. */
  readonly clientSecret: string;
}

export interface LinearSettings {
  /** The application to read on; `null` when none is configured. */
  readonly app: LinearAppSettings | null;
}

const SECTION = "issue_tracker.linear";
const APP_KEYS = ["client_id", "client_secret"] as const;

/** A mapping, or nothing; anything else is refused naming `field`. */
function mappingOf(raw: unknown, field: string): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw))
    throw new TrackerConfigError(field, `${field} must be a mapping`);
  return raw;
}

/** Refuse a key the section does not have. */
function refuseUnknown(
  section: Record<string, unknown>,
  known: readonly string[],
  field: string,
): void {
  for (const key of Object.keys(section))
    if (!known.includes(key))
      throw new TrackerConfigError(
        `${field}.${key}`,
        `${field}.${key} is not a setting (known: ${known.join(", ")})`,
      );
}

/** A credential reference: a scheme, `://` and a path without whitespace, as a provider account's is. */
const REFERENCE = /^[a-z][a-z0-9+.-]*:\/\/[^\s\0]+$/;
const LONGEST_REFERENCE = 1024;

/**
 * One credential reference. Anything else is refused with its value
 * withheld, so a secret pasted where the reference belongs never reaches a
 * message.
 */
function referenceOf(raw: unknown, field: string): string {
  if (
    typeof raw !== "string" ||
    raw.length > LONGEST_REFERENCE ||
    !REFERENCE.test(raw) ||
    maskCredentialShapes(raw, "\u0000") !== raw
  )
    throw new TrackerConfigError(
      field,
      `${field} must be a credential reference, a scheme, :// and a path (such as op://vault/item/field), that the machine file's credential_command resolves; the value given is not shown`,
    );
  return raw;
}

function appOf(raw: unknown): LinearAppSettings | null {
  const field = `${SECTION}.app`;
  if (raw === undefined || raw === null) return null;
  const app = mappingOf(raw, field);
  refuseUnknown(app, APP_KEYS, field);
  return {
    clientId: referenceOf(app.client_id, `${field}.client_id`),
    clientSecret: referenceOf(app.client_secret, `${field}.client_secret`),
  };
}

/** `issue_tracker.linear`, checked whatever the adapter; absent, no application. */
export function parseLinearSettings(raw: unknown): LinearSettings {
  const section = mappingOf(raw, SECTION);
  refuseUnknown(section, ["app"], SECTION);
  return { app: appOf(section.app) };
}
