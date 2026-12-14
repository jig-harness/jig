/**
 * Shared records held in memory, for a test of `jig dispatch clear`'s settle
 * of a cleared launch's claims: the claims it lists, every call it takes, and
 * a switch that refuses every write as a forge that does not answer would.
 */
import { failed, ok } from "../../shared/outcome.ts";
import {
  type ClaimSays,
  isPullTarget,
  type SharedClaim,
  type SharedRecords,
  type SharedStage,
} from "../../shared/records/shared.ts";
import type { ClearedForge } from "../lib/cleared-claims.ts";

export const HOST = "thishostdigest";

export interface MemoryRecords {
  forge: Pick<Required<ClearedForge>, "records" | "host">;
  claims: SharedClaim[];
  /** Each call, as `<op> <stage or pr> <id>`. */
  calls: string[];
  /** Refuse every end and release from now on. */
  refuseWrites(): void;
  /** Refuse every listing from now on. */
  refuseReads(): void;
}

/** A trusted claim that reads, open unless `over` gives it an end. */
export function claimOf(
  id: number,
  stage: SharedStage,
  over: Partial<ClaimSays>,
): SharedClaim {
  return {
    id,
    stage,
    login: "maintainer",
    createdAt: "2026-01-01T00:00:00Z",
    trusted: true,
    says: {
      ok: true,
      value: {
        pr: 7,
        attempt: 1,
        at: "2026-01-01T00:00:00.000Z",
        run: "tick",
        action: stage === "drive" ? "rearm" : "followup",
        record: null,
        host: HOST,
        owner: true,
        facts: null,
        change: null,
        conflictStop: false,
        end: null,
        legacy: false,
        ...over,
      },
    },
  };
}

export function memoryRecords(claims: SharedClaim[] = []): MemoryRecords {
  const calls: string[] = [];
  let refusing = false;
  let unread = false;
  const records: SharedRecords = {
    medium: "forge",
    async list(target, stage) {
      calls.push(
        `list ${stage} ${isPullTarget(target) ? target.pr : target.item}`,
      );
      if (unread) return failed("unreadable", "the forge did not answer");
      return ok(claims.filter((c) => c.stage === stage));
    },
    async listRepository() {
      return new Map();
    },
    async claim() {
      return failed("not-posted", "a memory record makes no claim");
    },
    async check() {
      return failed("unreadable", "a memory record checks nothing");
    },
    async end(_target, stage, own, end, host) {
      calls.push(`end ${stage} ${own}`);
      if (refusing) return failed("not-written", "the forge did not answer");
      const c = claims.find((x) => x.id === own);
      if (c === undefined || !c.says.ok)
        return failed("not-own", `comment ${own} is no claim`);
      const named = host ?? c.says.value.host;
      c.says = { ok: true, value: { ...c.says.value, end, host: named } };
      return ok(undefined);
    },
    async release(_target, own) {
      calls.push(`release ${own}`);
      if (refusing) return failed("not-released", "the forge did not answer");
      const i = claims.findIndex((x) => x.id === own);
      if (i < 0) return failed("not-found", `comment ${own} is gone`);
      claims.splice(i, 1);
      return ok(undefined);
    },
    async budget() {
      return failed("unreadable", "a memory record has no budget");
    },
  };
  return {
    forge: { records, host: HOST },
    claims,
    calls,
    refuseWrites: () => {
      refusing = true;
    },
    refuseReads: () => {
      unread = true;
    },
  };
}
