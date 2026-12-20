/**
 * What a repository's `do_item` section adds to every claim:
 *
 * - `claim_from`: the canonical states work may start from. Unset, a claim
 *   keeps its own restrictions (never `in_progress` or `pr_open`), and is not limited to
 *   `dispatch.states`. Set, an item in any other state, or in a status that
 *   maps to no canonical state, is refused with nothing written.
 * - `claim_marker`: a successful claim posts the claim marker
 *   (`claim-marker.ts`). Off by default.
 * - `override_label`: the label a claim a person started ahead of open
 *   blockers adds to the item (`blocker-override.ts`). Unset by default.
 *
 * A value the claim cannot use is an error naming the field, so a
 * misconfigured repository fails the claim rather than claiming unchecked.
 */
import { isRecord } from "../../../../../plugin/shared/guards.ts";
import {
  JigError,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import {
  type MergeTarget,
  policySettings,
} from "../../../../../plugin/shared/repo-command.ts";
import { doItemSection } from "../../../../../plugin/shared/pickup/overlay.ts";
import {
  CANONICAL_STATES,
  type CanonicalState,
} from "../../../../../plugin/shared/tracker/port.ts";

/** The `do_item` section holds a claim setting the claim cannot use. */
class ClaimSettingsError extends JigError<"invalid-claim-setting"> {
  constructor(reason: string) {
    super("invalid-claim-setting", reason);
  }
}

export interface ClaimSettings {
  claimFrom: CanonicalState[] | null;
  claimMarker: boolean;
  /** `do_item.override_label`; `null` when unset. */
  overrideLabel: string | null;
}

function overrideLabel(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.trim() === "")
    throw new ClaimSettingsError(
      "do_item.override_label must be a label's name (nonempty text)",
    );
  return value;
}

/**
 * States a claim never starts from. The claim moves an item to in_progress,
 * and an item in pr_open already has a pull request: either is someone's. An
 * item in blocked waits on a person's answer.
 */
const CLAIM_FROM_BARRED: readonly (readonly [string, string])[] = [
  ["in_progress", "an item there is already someone's"],
  ["pr_open", "an item there is already someone's"],
  ["blocked", "an item there waits on a person's answer"],
];

function claimFrom(value: unknown): CanonicalState[] | null {
  if (value === undefined || value === null) return null;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((s) => !(CANONICAL_STATES as readonly unknown[]).includes(s))
  )
    throw new ClaimSettingsError(
      `do_item.claim_from must be a nonempty list of canonical states (${CANONICAL_STATES.join(", ")})`,
    );
  if (new Set(value).size !== value.length)
    throw new ClaimSettingsError("do_item.claim_from lists a state twice");
  const barred = CLAIM_FROM_BARRED.find(([state]) => value.includes(state));
  if (barred)
    throw new ClaimSettingsError(
      `do_item.claim_from cannot list ${barred[0]}: ${barred[1]}`,
    );
  return value as CanonicalState[];
}

/** The claim settings `overlay` sets; every one unset keeps today's claim. */
export function claimSettingsOf(
  overlay: Record<string, unknown> | null,
): ClaimSettings {
  const section = doItemSection(overlay);
  if (section === undefined || section === null)
    return { claimFrom: null, claimMarker: false, overrideLabel: null };
  if (!isRecord(section))
    throw new ClaimSettingsError("do_item must be a mapping");
  const marker = section.claim_marker;
  if (marker !== undefined && marker !== null && typeof marker !== "boolean")
    throw new ClaimSettingsError("do_item.claim_marker must be true or false");
  return {
    claimFrom: claimFrom(section.claim_from),
    claimMarker: marker === true,
    overrideLabel: overrideLabel(section.override_label),
  };
}

/**
 * The claim settings a claim applies: those of the branch the item's work
 * merges into (`policySettings`; the default branch when no base is
 * known), like `do_item.preflight_command`, so a branch cannot widen its
 * own allowed states, switch off the marker or drop the override label.
 * When a known base cannot be read, the claim is refused. When only the
 * default branch was asked and cannot be read, a working tree that sets
 * any of them refuses the claim; one that sets none claims with the
 * defaults.
 */
export async function claimSettingsFromBase(
  root: string,
  workingTree: Record<string, unknown> | null,
  target: MergeTarget = {},
): Promise<Outcome<ClaimSettings, "unreadable">> {
  // One read answers every field, so a restriction read is never dropped
  // because a second read failed.
  const read = await policySettings(
    root,
    "do_item",
    ["claim_from", "claim_marker", "override_label"],
    target,
  );
  if (read.ok)
    return {
      ok: true,
      value: claimSettingsOf({
        do_item: {
          claim_from: read.value.claim_from,
          claim_marker: read.value.claim_marker,
          override_label: read.value.override_label,
        },
      }),
    };
  // A known base that cannot be read refuses whatever the working tree says:
  // its restrictions would otherwise be dropped unseen.
  const own = claimSettingsOf(workingTree);
  if (
    read.failure.code === "unreadable" &&
    own.claimFrom === null &&
    !own.claimMarker &&
    own.overrideLabel === null
  )
    return { ok: true, value: own };
  return {
    ok: false,
    failure: {
      code: "unreadable",
      reason: `do_item.claim_from, do_item.claim_marker and do_item.override_label are read from the branch the work merges into, which could not be read: ${read.failure.reason}`,
    },
  };
}
