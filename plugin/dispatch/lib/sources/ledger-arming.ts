import {
  type Adoption,
  adopts,
  assignedToServed,
  requiresManualTrustedDrive,
} from "../adopt.ts";
import { commandLabel, hasCommand, type LabelConfig } from "../labels.ts";
import { pickupAsked, type PickupArms } from "../pickup-arms.ts";
import {
  type BlockedStop,
  rearmBinding,
  type RearmStop,
} from "../rearm-binding.ts";
import type { DrivenPr, Evidence } from "../types.ts";
import type { OpenPr } from "./ledgers.ts";

/** What a reading holds that decides whether a pull request with no ledger is armed. */
export interface ArmingReading {
  labels: LabelConfig | null;
  adoption: Adoption | null;
  nowMs: number;
  pickupArms?: PickupArms;
}

/**
 * A pull request with no ledger whose `drive` label, served assignment,
 * completed pickup or adoption rule asks for one: the plan arms it once per
 * head commit.
 */
export function unarmed(
  pr: OpenPr,
  base: Omit<DrivenPr, "class" | "why" | "evidence">,
  r: ArmingReading,
  retry = false,
): DrivenPr | null {
  const asked = retry
    ? {
        asks: "a person requested another initial arm at this head",
        evidence: {},
      }
    : askedToArm(pr, r);
  if (asked === null) return null;
  // The once-per-head rule needs the commit it arms: without one nothing starts.
  if (typeof pr.headRefOid !== "string" || pr.headRefOid === "")
    return {
      ...base,
      class: "unplaced",
      why: `no drive ledger, and ${asked.asks}, but the pull request's head commit does not read, so the once-per-head rule cannot be kept; nothing is armed`,
      evidence: {},
    };
  return {
    ...base,
    class: "unarmed",
    why: `no drive ledger, and ${asked.asks}: arm a drive on any account`,
    evidence: { ledger: "none", headSha: pr.headRefOid, ...asked.evidence },
  };
}

/** What asks for a pull request with no ledger to be armed: a person's `drive` label, a served assignment, a completed pickup, else the adoption rule; `null` when nothing does. */
function askedToArm(
  pr: OpenPr,
  r: ArmingReading,
): {
  asks: string;
  evidence: { adopted?: string; pickupArm?: true; assignedTo?: string };
} | null {
  const { labels, adoption } = r;
  if (labels !== null && hasCommand(labels, pr.labels, "drive"))
    return { asks: "a person's drive label asks for one", evidence: {} };
  const assignee = assignedToServed(pr, adoption, labels);
  if (assignee !== null)
    return {
      asks: `assigned to served login ${assignee}`,
      evidence: { assignedTo: assignee },
    };
  if (requiresManualTrustedDrive(pr.author, adoption)) return null;
  if (pickupAsked(r.pickupArms, pr))
    return {
      asks: "its completed process pickup handed off the first drive",
      evidence: { pickupArm: true },
    };
  const adopted =
    adoption === null ? null : adopts(pr, adoption, labels, r.nowMs);
  return adopted === null
    ? null
    : {
        asks: "the repository's adoption rule (dispatch.adopt) adopts it",
        evidence: { adopted },
      };
}

interface RearmReading {
  labels: LabelConfig | null;
  slug: string;
  login: string | null;
}

/** Evidence from a person's explicit request, where its label remains. */
export function rearmRequest(
  pr: OpenPr,
  r: RearmReading,
  comments: readonly unknown[],
  stop: RearmStop | BlockedStop | null,
  unarmedHead?: string,
): Evidence {
  if (
    r.labels === null ||
    (stop === null && !hasCommand(r.labels, pr.labels, "rearm"))
  )
    return {};
  const request = rearmBinding(
    { repo: r.slug, number: pr.number },
    r.login,
    comments,
    commandLabel(r.labels, "rearm"),
    stop,
    unarmedHead,
  );
  if (hasCommand(r.labels, pr.labels, "rearm")) return request;
  return typeof request.rearmFailure === "string"
    ? {
        rearmFailure: request.rearmFailure,
        rearmRequestId: request.rearmRequestId ?? null,
      }
    : {};
}

/** A vanished ledger leaves a lapsed request, which the tick still retires. */
export function noLedger(
  pr: OpenPr,
  base: Omit<DrivenPr, "class" | "why" | "evidence">,
  r: RearmReading & ArmingReading,
  comments: readonly unknown[],
): DrivenPr | null {
  const request = rearmRequest(
    pr,
    r,
    comments,
    null,
    pr.headRefOid ?? undefined,
  );
  const drive = unarmed(pr, base, r, request.rearmUnarmed === true);
  if (drive !== null)
    return { ...drive, evidence: { ...drive.evidence, ...request } };
  return typeof request.rearmExpired === "string"
    ? {
        ...base,
        class: "unplaced",
        why: request.rearmExpired,
        evidence: request,
      }
    : null;
}
