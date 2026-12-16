/**
 * The frozen independent accounts. Each account is written from one blind
 * packet, bound to that packet's digest, and frozen at an instant before a
 * separate comparison sees the original description. An account written from
 * another input is refused rather than paired with a case.
 */
import { isoFromMs, parseMs } from "../../plugin/shared/time.ts";
import type { Case } from "./cases.ts";
import { accountId, type BlindPacket } from "./packet.ts";

export interface FrozenAccount {
  case: string;
  /** The blind packet's digest the account read. */
  packet: string;
  frozenAt: number;
  text: string;
  /** The account's content digest, derived from the case, packet and text. */
  id: string;
}

export interface AccountResult {
  accounts: Map<string, FrozenAccount>;
  problems: string[];
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Read accounts against the frozen sample and its blind packets. */
export function readAccounts(
  raws: readonly unknown[],
  cases: ReadonlyMap<string, Case>,
  packets: ReadonlyMap<string, BlindPacket>,
): AccountResult {
  const accounts = new Map<string, FrozenAccount>();
  const problems: string[] = [];
  raws.forEach((raw, index) => {
    const item = record(raw);
    const caseId = typeof item.case === "string" ? item.case : "";
    const packetId = typeof item.packet === "string" ? item.packet : "";
    const text = typeof item.text === "string" ? item.text : "";
    const frozenAt =
      typeof item.frozenAt === "string" ? parseMs(item.frozenAt) : Number.NaN;
    const where = caseId !== "" ? caseId : `line ${index + 1}`;
    const c = cases.get(caseId);
    if (c === undefined) {
      problems.push(`${where}: the account names no matched case`);
      return;
    }
    if (!Number.isFinite(frozenAt)) {
      problems.push(`${where}: the account has no valid frozen instant`);
      return;
    }
    if (text.trim() === "") {
      problems.push(`${where}: the account is empty`);
      return;
    }
    const packet = packets.get(caseId);
    if (packet === undefined) {
      problems.push(`${where}: the case has no blind packet`);
      return;
    }
    if (packetId !== packet.id) {
      problems.push(
        `${where}: the account read another input; its packet digest does not match the frozen blind packet`,
      );
      return;
    }
    if (accounts.has(caseId)) {
      problems.push(`${where}: a second account for the case is refused`);
      return;
    }
    accounts.set(caseId, {
      case: caseId,
      packet: packetId,
      frozenAt,
      text,
      id: accountId(packet, text),
    });
  });
  return { accounts, problems };
}

/** A missing account, or a packet mismatch, as report evidence. */
export function missingAccounts(
  cases: readonly Case[],
  accounts: ReadonlyMap<string, FrozenAccount>,
): string[] {
  return cases
    .filter((c) => !accounts.has(c.id))
    .map((c) => `${c.id}: no frozen independent account`);
}

/** The account's frozen instant, in ISO 8601, for the report. */
export function frozenText(account: FrozenAccount): string {
  return isoFromMs(account.frozenAt);
}
