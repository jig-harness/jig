/**
 * `targetedChecks`: whether the drive opted in to the targeted local checks
 * (`arm-drive.ts --targeted-checks`), kept in the drive state so the choice
 * spans every process that drives the PR, and in the drive ledger so a
 * takeover from another clone keeps it. The driver hands it to every pass as
 * `JIG_TARGETED_CHECKS` (`../driver/targeted-checks.ts`).
 *
 * Absent means off: only an opt-in is stored, and withdrawing it removes the
 * field. Optional in a stored state, like `roundsGranted`: a file written
 * before the field existed reads as off.
 *
 * Written by `drive-state.ts set-targeted-checks <PR> --set on|off`, which
 * prints the choice it leaves.
 */
import {
  fail,
  printCliOut,
} from "../../../../../../../plugin/shared/drive/cli.ts";
import type { StateStore } from "./store.ts";

/** Absent, or a boolean: what a stored state or ledger may hold. */
export function isOptionalTargetedChecks(v: unknown): boolean {
  return v === undefined || typeof v === "boolean";
}

/** Whether `v`, a stored `targetedChecks`, is an opt-in. */
export function isOptedIn(v: { targetedChecks?: boolean }): boolean {
  return v.targetedChecks === true;
}

/** `set-targeted-checks <PR> --set on|off`: record the opt-in, or remove it. */
export async function setTargetedChecks(
  store: StateStore,
  value: string,
): Promise<number> {
  if (value !== "on" && value !== "off")
    return fail(2, "set-targeted-checks requires --set on|off");
  await store.update((s) => {
    const { targetedChecks: _was, ...rest } = s;
    return value === "on" ? { ...rest, targetedChecks: true } : rest;
  });
  printCliOut(value);
  return 0;
}
