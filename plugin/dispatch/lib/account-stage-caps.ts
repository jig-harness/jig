/**
 * An account's per-stage slot caps (`accounts[].stage_caps`): the most of
 * the account's slots that launches of one launching stage may hold at once,
 * within its `max_per_account`. A long `rearm` drive then cannot fill every
 * slot on an account that also serves short `followup` and `pickup` passes.
 *
 * The map names launching stages (`rearm`, `pickup`, `followup`, `steward`,
 * `drive` read as `rearm`) and gives each a whole number no greater than the
 * account's `max_per_account` (any number while that is `0`, which closes
 * the account whatever its caps). A stage left out is bound by the
 * account's ceiling alone. A cap of `0` holds the stage out of new launches,
 * pending replays and takeovers on the account, as `max_per_account: 0` holds
 * out every stage; any other cap closes the account to a new slot of that
 * stage once that many of its slots hold launches of the stage. A takeover
 * that shares the slot of the record it replaces takes no new slot, so a
 * stage cap never refuses it.
 *
 * A launch record holds its slot under its stage (a takeover is `rearm`), and
 * a live driver no record accounts for holds one under `rearm`
 * (`slot-holds.ts`).
 */
import { isMapping } from "../../shared/config-layers.ts";
import { ok } from "../../shared/outcome.ts";
import {
  aliasHint,
  canonicalStage,
  repeatedStage,
} from "../../shared/stage-aliases.ts";
import { launchStage } from "./account-cursor.ts";
import { SERVED_STAGES, type ServedStage } from "./account-stages.ts";
import type { LaunchRecord } from "./launches.ts";
import { type Checked, invalid } from "./machine-values.ts";

/** The configured cap per launching stage; a stage left out has none. */
export type StageCaps = Partial<Record<ServedStage, number>>;

/** Slots held per launching stage on one account. */
export type StageHeld = Partial<Record<ServedStage, number>>;

/** What the stage-cap checks read of an account's slots. */
export interface StageSlots {
  account: {
    name: string;
    stageCaps?: StageCaps;
    /** The local file that supplied the caps, when it overrode the base. */
    stageCapsSource?: string;
  };
  heldByStage?: StageHeld;
}

const KNOWN = SERVED_STAGES.join(", ");

/**
 * An account's `stage_caps`: absent or `null` is none; else a mapping from
 * distinct launching stages to whole numbers within `maxPerAccount`.
 */
export function accountStageCaps(
  value: unknown,
  where: string,
  maxPerAccount: number,
): Checked<StageCaps | undefined> {
  if (value === undefined || value === null) return ok(undefined);
  if (!isMapping(value))
    return invalid(
      `${where} must be a mapping from a launching stage (${KNOWN}) to a non-negative whole number`,
    );
  const caps: StageCaps = {};
  const written = new Map<string, string>();
  for (const [name, cap] of Object.entries(value)) {
    const stage = canonicalStage(name);
    if (!(SERVED_STAGES as readonly string[]).includes(stage))
      return invalid(
        `${where} names an unknown stage ${name}: a cap applies to ${KNOWN}${aliasHint()}`,
      );
    const earlier = written.get(stage);
    if (earlier !== undefined)
      return invalid(repeatedStage(where, earlier, name));
    written.set(stage, name);
    if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 0)
      return invalid(`${where}.${name} must be a non-negative whole number`);
    if (maxPerAccount > 0 && cap > maxPerAccount)
      return invalid(
        `${where}.${name} is ${cap}, above the account's max_per_account of ${maxPerAccount}`,
      );
    caps[stage as ServedStage] = cap;
  }
  return ok(Object.keys(caps).length === 0 ? undefined : caps);
}

/** The slots launches of `stage` hold on the account. */
function stageHeld(slots: StageSlots, stage: ServedStage): number {
  return slots.heldByStage?.[stage] ?? 0;
}

/** Count (`1`) or give back (`-1`) one slot of `stage`, never below zero. */
export function shiftStageHeld(
  slots: { heldByStage?: StageHeld },
  stage: ServedStage,
  sign: 1 | -1,
): void {
  const byStage = slots.heldByStage ?? {};
  byStage[stage] = Math.max(0, (byStage[stage] ?? 0) + sign);
  slots.heldByStage = byStage;
}

function sourceNote(slots: StageSlots): string {
  const source = slots.account.stageCapsSource;
  return source === undefined ? "" : ` (stage_caps from ${source})`;
}

/** A zero cap on `stage` closes even a slot already reserved by this account. */
export function zeroStageCapBlock(
  slots: StageSlots,
  stage: ServedStage | undefined,
): string | null {
  if (stage === undefined || slots.account.stageCaps?.[stage] !== 0)
    return null;
  return `${slots.account.name}: stage_caps.${stage} is 0${sourceNote(slots)}`;
}

/** A zero cap on the stage of a reserved launch `record` holds its replay out; `null` when it does not. */
export function zeroReplayStageBlock(
  slots: StageSlots,
  record: { action?: LaunchRecord["action"] },
): string | null {
  return record.action === undefined
    ? null
    : zeroStageCapBlock(slots, launchStage({ action: record.action }));
}

/** Why the account has no new slot for `stage` under a nonzero cap; `null` when it has one or sets no cap. */
export function stageFull(
  slots: StageSlots,
  stage: ServedStage | undefined,
): string | null {
  const cap =
    stage === undefined ? undefined : slots.account.stageCaps?.[stage];
  if (stage === undefined || cap === undefined || cap === 0) return null;
  const held = stageHeld(slots, stage);
  return held >= cap
    ? `${stage} stage cap full (${held}/${cap})${sourceNote(slots)}`
    : null;
}

/** Why the account's cap on `stage` closes it to a new launch of that stage; `null` when it is open. */
export function stageCapBlock(
  slots: StageSlots,
  stage: ServedStage | undefined,
): string | null {
  return zeroStageCapBlock(slots, stage) ?? stageFull(slots, stage);
}

/** The account's occupancy of `stage` against its cap, or that a zero cap holds the stage out, for a wait's slot line; empty when it sets none. */
export function stageCapNote(
  slots: StageSlots,
  stage: ServedStage | undefined,
): string {
  const cap =
    stage === undefined ? undefined : slots.account.stageCaps?.[stage];
  if (stage === undefined || cap === undefined) return "";
  if (cap === 0) return ` (stage_caps.${stage} is 0${sourceNote(slots)})`;
  return ` (${stage} ${stageHeld(slots, stage)}/${cap} stage cap${sourceNote(slots)})`;
}

/** Every capped stage's occupancy against its cap, for a status snapshot; nothing when the account sets none. */
export function stageCapPart(
  slots: StageSlots,
):
  | { stageCaps: Record<string, { held: number; cap: number }> }
  | Record<never, never> {
  const caps = slots.account.stageCaps;
  if (caps === undefined) return {};
  return {
    stageCaps: Object.fromEntries(
      SERVED_STAGES.flatMap((stage) => {
        const cap = caps[stage];
        return cap === undefined
          ? []
          : [[stage, { held: stageHeld(slots, stage), cap }]];
      }),
    ),
  };
}

/** Each capped stage's occupancy in one phrase for a report's reason; `null` when the account sets no cap. */
export function stageCapSummary(slots: StageSlots): string | null {
  const caps = slots.account.stageCaps;
  if (caps === undefined) return null;
  const parts = SERVED_STAGES.flatMap((stage) => {
    const cap = caps[stage];
    return cap === undefined
      ? []
      : [`${stage} ${stageHeld(slots, stage)}/${cap}`];
  });
  return `stage caps ${parts.join(", ")}${sourceNote(slots)}`;
}
