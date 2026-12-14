/**
 * A fake hub's claim calls and a fake forge's shared records, in memory, for
 * the host's hub-fronted shared records: every call each takes, a switch that
 * makes the hub stop answering (or answer its quarantine, or answer late),
 * and the forge's answer to a claim.
 */
import { ok, type Outcome } from "../../../shared/outcome.ts";
import {
  type ClaimAnswer,
  type ClaimCode,
  isPickupTarget,
  type SharedClaim,
  type SharedOp,
  type SharedRecords,
} from "../../../shared/records/shared.ts";
import type { HubCallAnswer, HubCaller } from "../claim-session.ts";

interface Row {
  host: string;
  attempt: number;
  ended: boolean;
}

export interface FakeHub {
  send: HubCaller;
  /** Each call, as `<call> <target>`, `renew <n>` for a renewal. */
  calls: string[];
  /** Who holds each target, by `<repository> <stage> <pr or item>`. */
  rows: Map<string, Row>;
  /** How the hub answers from now on. */
  mode: "up" | "down" | "quarantine" | "slots-full" | "late";
  /** The timeouts the calls were made with. */
  timeouts: number[];
  /** One ordered trace over this fake and the forge's, when the test shares it. */
  trace?: string[];
}

function keyOf(body: Record<string, unknown>): string {
  return `${String(body.repository)} ${String(body.stage)} ${String(body.pr ?? body.item)}`;
}

/** A fake hub that grants as `host`. */
export function fakeHub(host = "this-host"): FakeHub {
  const rows = new Map<string, Row>();
  const calls: string[] = [];
  const timeouts: number[] = [];
  const hub: FakeHub = {
    calls,
    rows,
    timeouts,
    mode: "up",
    send: async (call, body, timeoutMs): Promise<HubCallAnswer> => {
      timeouts.push(timeoutMs);
      const leases = Array.isArray(body.leases)
        ? (body.leases as Record<string, unknown>[])
        : [];
      const named =
        call === "renew" ? `renew ${leases.length}` : `${call} ${keyOf(body)}`;
      calls.push(named);
      hub.trace?.push(`hub:${named}`);
      if (hub.mode === "down")
        return { ok: false, code: "unreachable", reason: "no answer" };
      if (hub.mode === "late") {
        await Bun.sleep(timeoutMs + 5);
        return { ok: false, code: "unreachable", reason: "deadline passed" };
      }
      if (hub.mode === "quarantine" && call === "claim")
        return {
          ok: false,
          code: "server-fault",
          protocolCode: "quarantine",
          reason: "quarantine",
        };
      if (hub.mode === "slots-full" && call === "claim")
        return {
          ok: false,
          code: "invalid",
          protocolCode: "slots-full",
          reason: "the host holds as many claims as its free slots",
        };
      if (call === "claim") {
        const key = keyOf(body);
        const row = rows.get(key);
        // As the hub's store: a live claim holds, even against its own host.
        if (row !== undefined && !row.ended)
          return {
            ok: false,
            code: "invalid",
            protocolCode: "held",
            reason: "another claim holds the target",
            detail: { holder: { host: row.host, attempt: row.attempt } },
          };
        const asked = typeof body.attempt === "number" ? body.attempt : 0;
        const attempt = Math.max((row?.attempt ?? 0) + 1, asked);
        rows.set(key, { host, attempt, ended: false });
        return { ok: true, body: { granted: true, attempt, leaseUntil: 1 } };
      }
      if (call === "check") {
        const row = rows.get(keyOf(body));
        return row !== undefined &&
          !row.ended &&
          row.host === host &&
          row.attempt === body.attempt
          ? { ok: true, body: { held: true, leaseUntil: 1 } }
          : { ok: true, body: { held: false, code: "superseded" } };
      }
      if (call === "end") {
        const row = rows.get(keyOf(body));
        if (
          row === undefined ||
          row.ended ||
          row.host !== host ||
          row.attempt !== body.attempt
        )
          return {
            ok: false,
            code: "invalid",
            protocolCode: "not-held",
            reason: "not held",
          };
        row.ended = true;
        return { ok: true, body: { ended: true } };
      }
      return {
        ok: true,
        body: {
          leases: leases.map((lease) => {
            const row = rows.get(keyOf(lease));
            return {
              outcome:
                row !== undefined &&
                !row.ended &&
                row.host === host &&
                row.attempt === lease.attempt
                  ? "renewed"
                  : "lost",
            };
          }),
        },
      };
    },
  };
  return hub;
}

export interface FakeForge {
  records: SharedRecords;
  /** The drive claims the forge lists. */
  listed: SharedClaim[];
  /** How many listings were read. */
  lists: number;
  /** Each call, as `<op> <target>`. */
  calls: string[];
  /** The forge's answer to the next claims. */
  answer: Outcome<ClaimAnswer, ClaimCode>;
  /** One ordered trace over this fake and the hub's, when the test shares it. */
  trace?: string[];
}

/** A fake forge whose claims hold as comment 101 unless told otherwise. */
export function fakeForge(): FakeForge {
  const calls: string[] = [];
  const forge: FakeForge = {
    calls,
    answer: ok({ kind: "holds", id: 101, attempt: 1 }),
    listed: [],
    lists: 0,
    records: {
      medium: "forge",
      list: async () => {
        forge.lists++;
        return ok(forge.listed);
      },
      listRepository: async () => new Map(),
      budget: async () => ok({ remaining: 1, limit: 1, resetAt: "" }),
      claim: async (target, draft) => {
        calls.push(`claim ${draft.stage}`);
        forge.trace?.push(`forge:claim ${draft.stage}`);
        // The forge medium writes nothing for a pickup and grants it.
        if (isPickupTarget(target))
          return ok({ kind: "holds", id: 0, attempt: 1 });
        return forge.answer;
      },
      check: async (_target, stage, own) => {
        calls.push(`check ${stage} ${own}`);
        forge.trace?.push(`forge:check ${stage} ${own}`);
        return ok({ verdict: "holds", own: null, winner: null, reason: "" });
      },
      end: async (_target, stage, own) => {
        calls.push(`end ${stage} ${own}`);
        forge.trace?.push(`forge:end ${stage} ${own}`);
        return ok(undefined);
      },
      release: async (_target, own) => {
        calls.push(`release ${own}`);
        forge.trace?.push(`forge:release ${own}`);
        return ok(undefined);
      },
    },
  };
  return forge;
}

/** A receipt's notes. */
export function notes(): { ops: SharedOp[]; record: (op: SharedOp) => void } {
  const ops: SharedOp[] = [];
  return { ops, record: (op) => ops.push(op) };
}
