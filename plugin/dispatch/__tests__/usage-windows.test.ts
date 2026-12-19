/**
 * An OpenCode Go account's usage windows before its launch starts
 * (`lib/usage-windows.ts`): read once per `USAGE_TTL_MS`, the reading kept
 * without the key, a spent window parking the account until its reset
 * through the wall admission reads, a refused key held as a refused
 * credential is, and every other failure letting the launch go ahead.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  budgetGovernor,
  memoryBudgetStore,
} from "../../shared/outbound/budget.ts";
import {
  type CallRecord,
  withLedgerPath,
  withLedgerWriter,
} from "../../shared/outbound/ledger.ts";
import { currentMs, isoFromMs, parseMs } from "../../shared/time.ts";
import { admitRearm, type LaunchKind, slotTable } from "../lib/accounts.ts";
import type { MachineAccount } from "../lib/machine-config.ts";
import {
  credentialSettings,
  providerAccount,
} from "../../shared/machine-file/provider-account.ts";
import { closeStateDb } from "../lib/state.ts";
import {
  lineUsage,
  readUsageReading,
  USAGE_TTL_MS,
  usageGate,
  usageSummary,
} from "../lib/usage-windows.ts";
import { accountWall } from "../lib/walls.ts";

const KEY = "sk-go-fedcba9876543210-secret";
const HOUR = 3_600_000;
const WALL_BACKOFF_MS = 3_600_000;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    closeStateDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});
function temp(): string {
  const root = mkdtempSync(join(tmpdir(), "usage-windows-"));
  roots.push(root);
  return root;
}

function account(
  root: string,
  provider = "opencode-go",
  baseUrl = "https://opencode.ai/zen/go/v1",
): MachineAccount {
  const settings = credentialSettings({
    credential_command: ["op", "read", "--no-newline"],
  });
  if (!settings.ok) throw new Error(settings.failure.reason);
  const read = providerAccount(
    {
      name: "go",
      kind: "provider",
      harness: "opencode",
      provider,
      base_url: baseUrl,
      credential: `op://Jig/${provider}/credential`,
      billing: "flat-rate",
      config_dir: join(root, "acct"),
    },
    "accounts[0]",
    settings.value,
    2,
  );
  if (!read.ok) throw new Error(read.failure.reason);
  return read.value;
}

type Window = { status: string; percent: number; resetsAt: string };

function windows(
  nowMs: number,
  over: Partial<Record<"rolling" | "weekly" | "monthly", Partial<Window>>> = {},
) {
  const at = (hours: number) => isoFromMs(nowMs + hours * HOUR);
  return {
    rolling: { status: "ok", percent: 20, resetsAt: at(3), ...over.rolling },
    weekly: { status: "ok", percent: 30, resetsAt: at(50), ...over.weekly },
    monthly: {
      status: "ok",
      percent: 40,
      resetsAt: at(400),
      ...over.monthly,
    },
  };
}

function answering(
  answer: () => Response,
  count: { sent: number } = { sent: 0 },
): typeof fetch {
  return (async () => {
    count.sent++;
    return answer();
  }) as unknown as typeof fetch;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

async function gate(
  root: string,
  acct: MachineAccount,
  fetchImpl: typeof fetch,
  nowMs: number,
  extra: { rows?: CallRecord[]; said?: string[] } = {},
) {
  const rows = extra.rows ?? [];
  const said = extra.said ?? [];
  const outcome = await withLedgerWriter(
    (row) => rows.push(row),
    () =>
      usageGate(acct, KEY, {
        wallBackoffMs: WALL_BACKOFF_MS,
        nowMs,
        root,
        fetchImpl,
        governor: budgetGovernor(memoryBudgetStore()),
        say: (line) => said.push(line),
      }),
  );
  for (const text of [JSON.stringify(outcome), ...said, JSON.stringify(rows)])
    expect(text).not.toContain(KEY);
  return { outcome, rows, said };
}

function rearm(): LaunchKind {
  return {
    kind: "pass",
    deadlineSec: 5400,
    codex: { on: true },
    stage: "rearm",
    allowed: { repo: "example-org/alpha", providers: ["opencode-go"] },
  };
}

/** Every file under `dir`, its text. */
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...filesUnder(path));
    else out.push(readFileSync(path, "latin1"));
  }
  return out;
}

describe("an OpenCode Go account whose windows are all ok", () => {
  it("launches, keeps the reading without the key, and records one request", async () => {
    const root = temp();
    const acct = account(root);
    const now = currentMs();
    const { outcome, rows } = await gate(
      root,
      acct,
      answering(() => json({ usage: windows(now) })),
      now,
    );
    expect(outcome).toEqual({ ok: true, value: undefined });
    expect(accountWall(acct, now, root)).toBeNull();
    expect(rows).toEqual([
      expect.objectContaining({
        system: "model-provider:opencode-go",
        operation: "UsageRead",
        requests: 1,
      }),
    ]);
    const reading = readUsageReading(acct, root);
    expect(reading?.windows?.rolling.percent).toBe(20);
    expect(reading?.failure).toBeNull();
  });
});

describe("a spent window", () => {
  for (const name of ["rolling", "weekly", "monthly"] as const)
    for (const spent of [{ status: "rate-limited" }, { percent: 100 }])
      it(`(${name}, ${JSON.stringify(spent)}) parks the account until that window's exact reset, and admission refuses it`, async () => {
        const root = temp();
        const acct = account(root);
        const now = currentMs();
        const body = { usage: windows(now, { [name]: spent }) };
        const reset = body.usage[name].resetsAt;
        const said: string[] = [];
        const { outcome } = await gate(
          root,
          acct,
          answering(() => json(body)),
          now,
          { said },
        );
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) expect(outcome.failure.code).toBe("rate-limited");
        const wall = accountWall(acct, now, root);
        expect(wall?.resetAt).toBe(reset);
        expect(wall?.refusal).toBe("rate-limited");
        expect(wall?.source).toContain(name);
        expect(said.join("\n")).toContain(reset);
        const table = slotTable([acct], [], now, root);
        expect(admitRearm(table, null, rearm())).toEqual({
          waits: expect.any(String),
        });
        expect(table[0]?.wall?.resetAt).toBe(reset);
        // Once the window resets the wall lifts and the account is admitted again.
        const after = slotTable([acct], [], parseMs(reset) + 1, root);
        expect(after[0]?.wall).toBeNull();
      });

  it("parks until the latest reset when several are spent", async () => {
    const root = temp();
    const acct = account(root);
    const now = currentMs();
    const body = {
      usage: windows(now, {
        rolling: { status: "rate-limited" },
        weekly: { percent: 104 },
      }),
    };
    await gate(
      root,
      acct,
      answering(() => json(body)),
      now,
    );
    expect(accountWall(acct, now, root)?.resetAt).toBe(
      body.usage.weekly.resetsAt,
    );
  });
});

describe("a refused key", () => {
  for (const [status, type] of [
    [401, "AuthError"],
    [403, null],
    [400, "EntitlementError"],
  ] as const)
    it(`(HTTP ${status}${type === null ? "" : ` ${type}`}) is unauthorized: the account is held as a refused credential is`, async () => {
      const root = temp();
      const acct = account(root);
      const now = currentMs();
      const { outcome } = await gate(
        root,
        acct,
        answering(() =>
          json(type === null ? {} : { type: "error", error: { type } }, status),
        ),
        now,
      );
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.failure.code).toBe("unauthorized");
      const wall = accountWall(acct, now, root);
      expect(wall?.source).toContain("unauthorized");
      expect(readUsageReading(acct, root)?.failure?.code).toBe("unauthorized");
    });
});

describe("a read that fails for any other reason", () => {
  for (const [name, fetchImpl] of [
    [
      "a network error",
      (async () => {
        throw new TypeError(`connect failed with ${KEY}`);
      }) as unknown as typeof fetch,
    ],
    ["a server fault", answering(() => json({}, 502))],
    ["an answer that does not parse", answering(() => new Response("<html>"))],
    [
      "a window with a bad reset",
      answering(() =>
        json({
          usage: {
            ...windows(currentMs()),
            rolling: { status: "ok", percent: 1, resetsAt: "soon" },
          },
        }),
      ),
    ],
  ] as const)
    it(`(${name}) lets the launch go ahead, parks nothing, and keeps the failure where a person sees it`, async () => {
      const root = temp();
      const acct = account(root);
      const now = currentMs();
      const { outcome, said } = await gate(root, acct, fetchImpl, now);
      expect(outcome).toEqual({ ok: true, value: undefined });
      expect(accountWall(acct, now, root)).toBeNull();
      expect(said.join("\n")).toContain("go");
      const reading = readUsageReading(acct, root);
      expect(reading?.failure).not.toBeNull();
      expect(usageSummary(reading)).toContain("last read failed");
      expect(
        admitRearm(slotTable([acct], [], now, root), null, rearm()),
      ).toMatchObject({ admitted: expect.anything() });
    });
});

describe("the reading's reuse", () => {
  it("sends no second request within USAGE_TTL_MS, and one after it", async () => {
    const root = temp();
    const acct = account(root);
    const now = currentMs();
    const count = { sent: 0 };
    const rows: CallRecord[] = [];
    const fetchImpl = answering(() => json({ usage: windows(now) }), count);
    await gate(root, acct, fetchImpl, now, { rows });
    await gate(root, acct, fetchImpl, now + USAGE_TTL_MS - 1, { rows });
    expect(count.sent).toBe(1);
    expect(rows.reduce((sum, r) => sum + (r.requests ?? 0), 0)).toBe(1);
    await gate(root, acct, fetchImpl, now + USAGE_TTL_MS, { rows });
    expect(count.sent).toBe(2);
  });

  it("does not ask again within USAGE_TTL_MS after a failed read either", async () => {
    const root = temp();
    const acct = account(root);
    const now = currentMs();
    const count = { sent: 0 };
    const fetchImpl = answering(() => json({}, 503), count);
    await gate(root, acct, fetchImpl, now);
    const again = await gate(root, acct, fetchImpl, now + 1000);
    expect(count.sent).toBe(1);
    expect(again.outcome.ok).toBe(true);
  });

  it("parks again from a kept reading whose window is still spent", async () => {
    const root = temp();
    const acct = account(root);
    const now = currentMs();
    const count = { sent: 0 };
    const body = { usage: windows(now, { rolling: { percent: 100 } }) };
    await gate(
      root,
      acct,
      answering(() => json(body), count),
      now,
    );
    rmSync(join(root, "walls"), { recursive: true, force: true });
    const again = await gate(
      root,
      acct,
      answering(() => json(body), count),
      now + 1000,
    );
    expect(count.sent).toBe(1);
    expect(again.outcome.ok).toBe(false);
    expect(accountWall(acct, now + 1000, root)?.resetAt).toBe(
      body.usage.rolling.resetsAt,
    );
  });
});

describe("a kept refusal of the key", () => {
  it("refuses a launch within USAGE_TTL_MS as the read did, without asking again", async () => {
    const root = temp();
    const acct = account(root);
    const now = currentMs();
    const count = { sent: 0 };
    const fetchImpl = answering(
      () => json({ type: "error", error: { type: "AuthError" } }, 401),
      count,
    );
    await gate(root, acct, fetchImpl, now);
    rmSync(join(root, "walls"), { recursive: true, force: true });
    const said: string[] = [];
    const again = await gate(root, acct, fetchImpl, now + 1000, { said });
    expect(count.sent).toBe(1);
    expect(again.outcome.ok).toBe(false);
    if (!again.outcome.ok)
      expect(again.outcome.failure.code).toBe("unauthorized");
    expect(accountWall(acct, now + 1000, root)?.source).toContain(
      "unauthorized",
    );
    expect(said.join("\n")).toContain("the account is held");
  });
});

describe("a reset more than 32 days ahead", () => {
  it("is an answer that does not read: nothing is parked and the launch goes ahead", async () => {
    const root = temp();
    const acct = account(root);
    const now = currentMs();
    const body = {
      usage: windows(now, {
        monthly: {
          status: "rate-limited",
          resetsAt: isoFromMs(now + 40 * 24 * HOUR),
        },
      }),
    };
    const said: string[] = [];
    const { outcome } = await gate(
      root,
      acct,
      answering(() => json(body)),
      now,
      {
        said,
      },
    );
    expect(outcome).toEqual({ ok: true, value: undefined });
    expect(accountWall(acct, now, root)).toBeNull();
    expect(readUsageReading(acct, root)?.failure).toMatchObject({
      code: "invalid",
    });
    expect(said.join("\n")).toContain("more than 32 days ahead");
  });

  it("at 32 days still parks, until that reset", async () => {
    const root = temp();
    const acct = account(root);
    const now = currentMs();
    const reset = isoFromMs(now + 31 * 24 * HOUR);
    const body = {
      usage: windows(now, {
        monthly: { status: "rate-limited", resetsAt: reset },
      }),
    };
    await gate(
      root,
      acct,
      answering(() => json(body)),
      now,
    );
    expect(accountWall(acct, now, root)?.resetAt).toBe(reset);
  });
});

describe("a park that cannot be recorded", () => {
  it("still refuses the launch, and its log line says the park was not recorded", async () => {
    const root = temp();
    const acct = account(root);
    // A file where the walls directory goes: no wall can be written.
    writeFileSync(join(root, "walls"), "");
    const now = currentMs();
    const said: string[] = [];
    const { outcome } = await gate(
      root,
      acct,
      answering(() =>
        json({ usage: windows(now, { rolling: { percent: 100 } }) }),
      ),
      now,
      { said },
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.failure.wallUnrecorded).toBe(true);
    expect(said.join("\n")).toContain("its park could not be recorded");
  });

  it("marks a refused key's hold that cannot be written", async () => {
    const root = temp();
    const acct = account(root);
    writeFileSync(join(root, "walls"), "");
    const { outcome } = await gate(
      root,
      acct,
      answering(() =>
        json({ type: "error", error: { type: "AuthError" } }, 401),
      ),
      currentMs(),
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok)
      expect(outcome.failure).toMatchObject({
        code: "unauthorized",
        wallUnrecorded: true,
      });
  });
});

describe("another provider's account", () => {
  it("is not read", async () => {
    const root = temp();
    const acct = account(root, "melious", "https://api.melious.ai/v1");
    const count = { sent: 0 };
    const { outcome } = await gate(
      root,
      acct,
      answering(() => json({}), count),
      currentMs(),
    );
    expect(outcome.ok).toBe(true);
    expect(count.sent).toBe(0);
    expect(readUsageReading(acct, root)).toBeNull();
  });
});

describe("the key", () => {
  it("is written to no file: not the reading, the wall, the hold, the ledger nor the budget record", async () => {
    const root = temp();
    const acct = account(root);
    const ledger = join(root, "ledger.sqlite");
    const now = currentMs();
    const said: string[] = [];
    let written = 0;
    for (const answer of [
      () => json({ usage: windows(now, { rolling: { percent: 100 } }) }),
      () => json({ type: "error", error: { type: "AuthError" } }, 401),
      () => json({}, 500),
    ]) {
      // A fresh reading each time, so every answer is asked for.
      rmSync(join(root, "usage-windows"), { recursive: true, force: true });
      await withLedgerPath(ledger, () =>
        usageGate(acct, KEY, {
          wallBackoffMs: WALL_BACKOFF_MS,
          nowMs: now,
          root,
          fetchImpl: answering(answer),
          say: (line) => said.push(line),
        }),
      );
      closeStateDb(root);
      const files = filesUnder(root);
      written = Math.max(written, files.length);
      for (const text of files) expect(text).not.toContain(KEY);
    }
    expect(written).toBeGreaterThan(2);
    for (const text of said) expect(text).not.toContain(KEY);
  });
});

describe("what a reader is shown", () => {
  it("names each window's percent and reset, and when it was read", async () => {
    const root = temp();
    const acct = account(root);
    const now = currentMs();
    const body = { usage: windows(now, { weekly: { percent: 100 } }) };
    await gate(
      root,
      acct,
      answering(() => json(body)),
      now,
    );
    const line = lineUsage(acct, root);
    expect(line).toEqual({
      readAt: isoFromMs(now),
      expiresAt: isoFromMs(now + USAGE_TTL_MS),
      windows: [
        {
          name: "rolling",
          status: "ok",
          percent: 20,
          resetsAt: body.usage.rolling.resetsAt,
          durationSec: 18_000,
        },
        {
          name: "weekly",
          status: "ok",
          percent: 100,
          resetsAt: body.usage.weekly.resetsAt,
          durationSec: 604_800,
        },
        {
          name: "monthly",
          status: "ok",
          percent: 40,
          resetsAt: body.usage.monthly.resetsAt,
        },
      ],
      failure: null,
    });
    const text = usageSummary(readUsageReading(acct, root));
    expect(text).toContain("rolling 20%");
    expect(text).toContain(
      `weekly 100% (spent, resets ${body.usage.weekly.resetsAt})`,
    );
    expect(text).toContain(
      `monthly 40% (resets ${body.usage.monthly.resetsAt})`,
    );
  });

  it("shows elapsed windows as reset while keeping the active monthly window", async () => {
    const root = temp();
    const acct = account(root);
    const now = currentMs();
    const usage = windows(now, {
      rolling: { resetsAt: isoFromMs(now + HOUR), percent: 99 },
      weekly: {
        resetsAt: isoFromMs(now + 2 * HOUR),
        status: "rate-limited",
        percent: 100,
      },
    });
    await gate(
      root,
      acct,
      answering(() => json({ usage })),
      now,
    );
    const resetAt = parseMs(usage.weekly.resetsAt);
    expect(lineUsage(acct, root, resetAt)?.windows).toEqual([
      {
        name: "rolling",
        resetsAt: usage.rolling.resetsAt,
        status: "reset",
        percent: null,
        durationSec: 18_000,
      },
      {
        name: "weekly",
        resetsAt: usage.weekly.resetsAt,
        status: "reset",
        percent: null,
        durationSec: 604_800,
      },
      { name: "monthly", ...usage.monthly },
    ]);
    const text = usageSummary(readUsageReading(acct, root), resetAt);
    expect(text).toContain("rolling reset (awaiting next read)");
    expect(text).toContain("weekly reset (awaiting next read)");
    expect(text).toContain("monthly 40%");
    expect(text).not.toMatch(/99%|100%|spent/);
  });

  it("is nothing for an account never read", () => {
    const root = temp();
    expect(lineUsage(account(root), root)).toBeNull();
    expect(usageSummary(null)).toBeNull();
  });
});
