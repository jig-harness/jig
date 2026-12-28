// Scope: Jira outbound breaker and hourly budget key carry-over across the
// legacy `jira-reads` key and site-scoped `jira-reads.<cloudId>` keys on both
// SQLite and PostgreSQL: which hold wins, what is left of a budget, and how a
// hold ends. `hub-storage-jira-keys-matrix.test.ts` has every combination.
import { expect, test } from "bun:test";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import { KEYS } from "../../packages/hub/src/program/source-breakers.ts";
import { PROJECT_ID } from "../packages/hub-jira-fixture.ts";
import { REPO_ID, TEAM } from "../packages/hub-linear-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";
import { startOutbound } from "./hub-storage-outbound-fixture.ts";
import {
  CALLS_PER_HOUR,
  DEST_A,
  DEST_B,
  ISSUE_ID,
  NEW_KEY_A,
  NEW_KEY_B,
  NOW_MS,
  STATES,
  WINDOW_START_MS,
  automaticRecord,
  buildConfig,
  closedRecord,
  openConnected,
  operatorRecord,
  readyJiraResponse,
  readyLinearResponse,
  seedOutbound,
} from "./hub-storage-jira-keys-fixture.ts";

test("same cloudId: operator hold under old key beats a closed or automatic record under new key", async () => {
  for (const newKind of ["closed", "open"] as const) {
    using f = recoveryFixture();
    const clock = createScriptedClock({ wallMs: NOW_MS });
    {
      using seedProc = await startOutbound(f, clock);
      await seedProc.hub.decideBreaker(
        { key: KEYS.jira, destination: DEST_A },
        clock.wallMs,
        () => ({
          next: operatorRecord(KEYS.jira, NOW_MS - 120_000),
          answer: null,
        }),
      );
      await seedProc.hub.decideBreaker(
        { key: NEW_KEY_A, destination: DEST_A },
        clock.wallMs,
        () => ({
          next:
            newKind === "closed"
              ? closedRecord(NEW_KEY_A)
              : automaticRecord(NEW_KEY_A, NOW_MS - 30_000, NOW_MS + 30_000),
          answer: null,
        }),
      );
    }
    const config = buildConfig(f.dir, "same", [
      { key: KEYS.jira, safeCheck: false },
    ]);
    let sent = 0;
    const { process, intake } = await openConnected(
      f,
      clock,
      config,
      async () => {
        sent += 1;
        return readyJiraResponse();
      },
    );
    using _proc = process;

    expect(intake.sourceHealth([REPO_ID]).hubCircuitBreakers).toMatchObject({
      complete: true,
      holds: [{ scopeId: NEW_KEY_A, recovery: { state: "operator" } }],
    });
    expect(
      await intake.issues?.jira?.startOf?.(
        PROJECT_ID,
        ISSUE_ID,
        new AbortController().signal,
      ),
    ).toBeUndefined();
    expect(sent).toBe(0);
    expect(intake.sourceHealth([REPO_ID]).hubCircuitBreakers).toMatchObject({
      complete: true,
      holds: [{ scopeId: NEW_KEY_A, recovery: { state: "operator" } }],
    });
  }
});

test("same cloudId: operator hold under old key with default safeCheck resumes to open (still held, sends 0)", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock({ wallMs: NOW_MS });
  {
    using seedProc = await startOutbound(f, clock);
    await seedOutbound(seedProc.hub, "operator", "old", clock);
  }
  const config = buildConfig(f.dir, "same");
  let sent = 0;
  const { process, intake } = await openConnected(
    f,
    clock,
    config,
    async () => {
      sent += 1;
      return readyJiraResponse();
    },
  );
  using _proc = process;

  expect(intake.sourceHealth([REPO_ID]).hubCircuitBreakers).toMatchObject({
    complete: true,
    holds: [{ scopeId: NEW_KEY_A, recovery: { state: "operator" } }],
  });
  expect(
    await intake.issues?.jira?.startOf?.(
      PROJECT_ID,
      ISSUE_ID,
      new AbortController().signal,
    ),
  ).toBeUndefined();
  expect(sent).toBe(0);
  expect(intake.sourceHealth([REPO_ID]).hubCircuitBreakers).toMatchObject({
    complete: true,
    holds: [{ scopeId: NEW_KEY_A, recovery: { state: "open" } }],
  });
});

test("same cloudId: partial hourly budget under old key or both continues to the limit and stops there", async () => {
  for (const written of ["old", "both"] as const) {
    using f = recoveryFixture();
    const clock = createScriptedClock({ wallMs: NOW_MS });
    {
      using seedProc = await startOutbound(f, clock);
      await seedOutbound(seedProc.hub, "budget-spent", written, clock, {
        oldUnits: written === "old" ? CALLS_PER_HOUR - 2 : 70,
        newUnits: written === "both" ? CALLS_PER_HOUR - 72 : undefined,
      });
    }
    const config = buildConfig(f.dir, "same");
    let sent = 0;
    const { process, intake } = await openConnected(
      f,
      clock,
      config,
      async () => {
        sent += 1;
        return readyJiraResponse();
      },
    );
    using _proc = process;

    // Exactly 2 requests remain in the current hour, then the 3rd is refused without sending.
    expect(
      await intake.issues?.jira?.startOf?.(
        PROJECT_ID,
        ISSUE_ID,
        new AbortController().signal,
      ),
    ).toBe("ready");
    expect(
      await intake.issues?.jira?.startOf?.(
        PROJECT_ID,
        ISSUE_ID,
        new AbortController().signal,
      ),
    ).toBe("ready");
    expect(
      await intake.issues?.jira?.startOf?.(
        PROJECT_ID,
        ISSUE_ID,
        new AbortController().signal,
      ),
    ).toBeUndefined();
    expect(sent).toBe(2);
    expect(intake.sourceHealth([REPO_ID]).hubCircuitBreakers).toEqual({
      complete: true,
      holds: [],
    });
  }
});

test("changed cloudId: old site under jira-reads never blocks new site, while new site own hold or spent budget applies", async () => {
  for (const state of STATES) {
    using f = recoveryFixture();
    const clock = createScriptedClock({ wallMs: NOW_MS });
    {
      using seedProc = await startOutbound(f, clock);
      // Old key has site A, new key has site B!
      await seedOutbound(seedProc.hub, state, "both", clock, {
        newTarget: { key: NEW_KEY_B, destination: DEST_B },
        oldUnits: CALLS_PER_HOUR,
        newUnits: CALLS_PER_HOUR,
      });
    }
    const config = buildConfig(
      f.dir,
      "changed",
      state === "operator" ? [{ key: NEW_KEY_B, safeCheck: false }] : undefined,
    );
    let sent = 0;
    const { process, intake } = await openConnected(
      f,
      clock,
      config,
      async () => {
        sent += 1;
        return readyJiraResponse();
      },
    );
    using _proc = process;

    expect(
      await intake.issues?.jira?.startOf?.(
        PROJECT_ID,
        ISSUE_ID,
        new AbortController().signal,
      ),
    ).toBeUndefined();
    expect(sent).toBe(0);
    const health = intake.sourceHealth([REPO_ID]).hubCircuitBreakers;
    expect(health.complete).toBe(true);
    expect(health.holds).toHaveLength(state === "budget-spent" ? 0 : 1);
  }
});

async function assertAutomaticHoldRecovers(
  written: "old" | "both",
  opts: { bothNewClosed?: boolean } = {},
): Promise<void> {
  using f = recoveryFixture();
  const clock = createScriptedClock({ wallMs: NOW_MS });
  {
    using seedProc = await startOutbound(f, clock);
    await seedOutbound(seedProc.hub, "automatic", written, clock, opts);
  }
  const config = buildConfig(f.dir, "same");
  let sent = 0;
  const { process, intake } = await openConnected(
    f,
    clock,
    config,
    async (url) => {
      sent += 1;
      return new URL(String(url)).pathname.endsWith("/myself")
        ? new Response(JSON.stringify({ timeZone: "UTC" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        : readyJiraResponse();
    },
  );
  using _proc = process;

  expect(intake.sourceHealth([REPO_ID]).hubCircuitBreakers).toMatchObject({
    complete: true,
    holds: [{ scopeId: NEW_KEY_A, recovery: { state: "open" } }],
  });
  expect(
    await intake.issues?.jira?.startOf?.(
      PROJECT_ID,
      ISSUE_ID,
      new AbortController().signal,
    ),
  ).toBeUndefined();
  expect(sent).toBe(0);

  await using _running = intake.start();
  const deadline = Date.now() + 10_000;
  while (
    intake.sourceHealth([REPO_ID]).hubCircuitBreakers.holds.length > 0 &&
    Date.now() < deadline
  ) {
    await Bun.sleep(20);
    await clock.advance(30_000);
  }
  expect(intake.sourceHealth([REPO_ID]).hubCircuitBreakers).toEqual({
    complete: true,
    holds: [],
  });

  const beforeStart = sent;
  expect(
    await intake.issues?.jira?.startOf?.(
      PROJECT_ID,
      ISSUE_ID,
      new AbortController().signal,
    ),
  ).toBe("ready");
  expect(sent).toBe(beforeStart + 1);
}

test("same cloudId: automatic hold carried over from old key clears cleanly once a recovery probe succeeds", async () => {
  await assertAutomaticHoldRecovers("old");
});

test("Jira off: Linear alone writes only linear-reads outbound rows and identical calls to main", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock({ wallMs: NOW_MS });
  const config = buildConfig(f.dir, "none");
  const urls: string[] = [];
  const { process, intake } = await openConnected(
    f,
    clock,
    config,
    async (url) => {
      urls.push(String(url));
      return readyLinearResponse();
    },
  );
  using _proc = process;

  expect(
    await intake.issues?.linear?.startOf?.(
      TEAM,
      "issue-1",
      new AbortController().signal,
    ),
  ).toBe("ready");
  expect(urls).toEqual(["https://api.linear.app/graphql"]);
  const rows = f.db
    .query<{ family: string; entity: string; binding: string }, []>(
      `SELECT family,entity,binding FROM event_record
        WHERE p='work' AND family IN ('breaker','outbound-budget')
        ORDER BY family,entity,revision`,
    )
    .all();
  expect(rows).toEqual([
    {
      family: "outbound-budget",
      entity: "linear-reads",
      binding: "https://api.linear.app/graphql",
    },
  ]);
});

test("same cloudId: automatic hold under old key beats a closed record under new key and recovers cleanly", async () => {
  await assertAutomaticHoldRecovers("both", { bothNewClosed: true });
});

test("same cloudId: child share grants under jira-reads.background carry over to the scoped share", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock({ wallMs: NOW_MS });
  const backgroundLimit = 96;
  {
    using seedProc = await startOutbound(f, clock);
    expect(
      await seedProc.hub.grantOutbound({
        key: `${KEYS.jira}.background`,
        destination: DEST_A,
        windowStartAtMs: WINDOW_START_MS,
        limit: backgroundLimit,
        atLeast: backgroundLimit,
        block: backgroundLimit,
        nowMs: NOW_MS,
        parent: { key: KEYS.jira, limit: CALLS_PER_HOUR },
      }),
    ).toEqual({
      ok: true,
      answer: { kind: "granted", units: backgroundLimit },
    });
  }
  const { process, hub } = await openConnected(
    f,
    clock,
    buildConfig(f.dir, "same"),
    async () => readyJiraResponse(),
  );
  using _proc = process;

  const again = await hub.grantOutbound({
    key: `${NEW_KEY_A}.background`,
    legacyKey: `${KEYS.jira}.background`,
    destination: DEST_A,
    windowStartAtMs: WINDOW_START_MS,
    limit: backgroundLimit,
    atLeast: 1,
    block: 1,
    nowMs: NOW_MS,
    parent: { key: NEW_KEY_A, legacyKey: KEYS.jira, limit: CALLS_PER_HOUR },
  });
  expect(again).toEqual({ ok: true, answer: { kind: "spent" } });
});
