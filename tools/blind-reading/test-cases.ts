/**
 * Shared synthetic cases for the study's tests: a small unified diff, the
 * head text it reads, raw case and claim records, and a pipeline helper
 * that freezes a sample, its packets, accounts and grading packet.
 */
import { type FrozenAccount, readAccounts } from "./accounts.ts";
import { type Case, selectSample } from "./cases.ts";
import { type Arm, type Claim, type ClaimClass, readClaims } from "./claims.ts";
import {
  DEFAULT_PACKET_OPTIONS,
  type BlindPacket,
  blindPacket,
} from "./packet.ts";
import { type GradingPacket, gradingPacket } from "./shuffle.ts";

import {
  COMPARED_AT,
  DESCRIPTION_AT,
  EVIDENCE,
  FROZEN_AT,
  LATER_AT,
  MERGED_AT,
  REVIEW_AT,
  caseIdFor,
  contextOf,
  diffOf,
  headFor,
  rawCaseOf,
} from "./synthetic.ts";

export {
  COMPARED_AT,
  DESCRIPTION_AT,
  EVIDENCE,
  FROZEN_AT,
  LATER_AT,
  MERGED_AT,
  REVIEW_AT,
  contextOf,
  diffOf,
};

export const headOf = headFor;

export const idOf = caseIdFor;

export function rawCase(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const number = typeof overrides.number === "number" ? overrides.number : 1;
  return { ...rawCaseOf({ number, added: 3 }), ...overrides };
}

export function rawClaim(
  caseNumber: number,
  arm: Arm,
  claimClass: ClaimClass,
  claim: string,
  evidence: string[] = [],
  comparedAt = COMPARED_AT,
): Record<string, unknown> {
  return {
    case: idOf(caseNumber),
    arm,
    class: claimClass,
    claim,
    evidence,
    comparedAt,
  };
}

export interface Frozen {
  sample: ReturnType<typeof selectSample>;
  cases: Map<string, Case>;
  packets: Map<string, BlindPacket>;
  accounts: Map<string, FrozenAccount>;
  claims: Claim[];
  packet: GradingPacket;
}

export function freeze(
  rawCases: Record<string, unknown>[],
  accounts: Record<string, string>,
  rawClaims: Record<string, unknown>[],
  seed = 1,
): Frozen {
  const sample = selectSample(rawCases);
  const cases = new Map(sample.cases.map((c) => [c.id, c]));
  const packets = new Map<string, BlindPacket>();
  for (const c of sample.cases) {
    packets.set(c.id, blindPacket(c, DEFAULT_PACKET_OPTIONS));
  }
  const accountRaws = Object.entries(accounts).map(([caseId, text]) => ({
    case: caseId,
    packet: packets.get(caseId)?.id ?? "missing",
    frozenAt: FROZEN_AT,
    text,
  }));
  const frozenAccounts = readAccounts(accountRaws, cases, packets).accounts;
  const claims = readClaims(rawClaims, cases, packets, frozenAccounts);
  const packet = gradingPacket(claims, seed);
  return {
    sample,
    cases,
    packets,
    accounts: frozenAccounts,
    claims,
    packet,
  };
}
