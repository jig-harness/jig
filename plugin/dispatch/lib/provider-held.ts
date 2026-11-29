/**
 * What this process holds for the one launch it runs: the names no pass of
 * it may carry (`credential_env`, as the machine file the wrapper read names
 * them) and, for a provider account's launch, the credential the wrapper
 * resolved or the supervisor was handed (`provider-launch.ts`). It lives in
 * this process's memory only, beside the launch record it is for, so a
 * record of another launch is never taken as masked for it.
 *
 * Opening the launch opens its secret scope (`shared/credentials.ts`):
 * every secret remembered while it is open, the credential and what a
 * failed credential command printed, is forgotten when the launch closes.
 */
import { openSecretScope, rememberSecret } from "../../shared/credentials.ts";

/** The line a transcript copy writes where lines were left out; a credential that is part of it could not be told apart from it. Kept here, apart from the credential command, so reading a transcript does not load the process runner and its signal handlers. */
export const OMITTED_LINE_TEXT = JSON.stringify({ type: "jig-omitted" });

interface HeldLaunch {
  record: string;
  withheld: readonly string[];
  value: string | null;
  release: () => void;
}

let held: HeldLaunch | null = null;

/** Open the launch `record` in this process, holding `withheld`, the names none of its passes may carry; an open launch of another record is closed first. */
export function openLaunch(record: string, withheld: readonly string[]): void {
  if (held !== null && held.record === record) {
    held.withheld = [...withheld];
    return;
  }
  closeLaunch();
  held = {
    record,
    withheld: [...withheld],
    value: null,
    release: openSecretScope(`launch:${record}`),
  };
}

/** Close the launch this process holds: its credential, its names and every secret its scope remembered are dropped. */
export function closeLaunch(): void {
  const launch = held;
  held = null;
  launch?.release();
}

/** Hold `value` as the credential of the launch `record`, opening the launch where it is not open; remembered so every mask in this process replaces it while the launch is open. */
export function holdCredential(record: string, value: string): void {
  if (held === null || held.record !== record) openLaunch(record, []);
  rememberSecret(value);
  if (held !== null) held.value = value;
}

/** The credential this process holds for the launch `record`; `null` when it holds none for it. */
export function heldCredential(record: string): string | null {
  return held !== null && held.record === record ? held.value : null;
}

/** The names no pass of the launch `record` may carry; `null` when this process has not opened that launch. */
export function heldWithheld(record: string): readonly string[] | null {
  return held !== null && held.record === record ? held.withheld : null;
}

/** Whether this process holds the resolved credential of the launch `record`, and so can mask what that launch printed. */
export function holdsCredentialOf(record: { id: string }): boolean {
  return heldCredential(record.id) !== null;
}
