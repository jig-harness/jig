import { ok } from "../../shared/outcome.ts";
import type { SharedClaim } from "../../shared/records/shared.ts";
import { driveHold } from "./actions/drive-hold.ts";
import type { ReadRecord } from "./launches.ts";
import { foreignHold } from "./shared-launches.ts";
import type { DrivenPr } from "./types.ts";

export type UnarmedHold = { kind: "armed" | "unread"; why: string };

/** The same-head arm hold the dispatcher reads, for a station with no ledger. */
export function unarmedHold(
  number: number,
  head: string,
  records: ReadRecord[],
  claims: SharedClaim[],
  host: string,
): UnarmedHold | null {
  if (head === "") return null;
  const pr: DrivenPr = {
    number,
    title: "",
    url: "",
    head: "",
    class: "unarmed",
    why: "",
    evidence: { headSha: head },
  };
  const shared = foreignHold(pr, ok(claims), host);
  if (shared.kind === "unread") return shared;
  const local = driveHold(pr, records);
  if (local.kind === "armed") return local;
  return shared.kind === "armed" ? { kind: "armed", why: shared.why } : null;
}
