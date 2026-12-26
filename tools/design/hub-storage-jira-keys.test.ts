// Scope: Jira outbound breaker and hourly budget key carry-over across the
// legacy `jira-reads` key and site-scoped `jira-reads.<cloudId>` keys on both
// SQLite and PostgreSQL: operator hold, automatic hold, and hourly grants
// across {old, new, both} x {same cloudId, changed cloudId, none}.
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Fetch } from "../../packages/hub/src/adapters/sources/http.ts";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import type { BreakerRecord } from "../../packages/hub/src/core/breaker.ts";
import { connectSources } from "../../packages/hub/src/program/sources.ts";
import {
  jiraBase,
  jiraInstanceId,
  readSources,
  readSourceSecrets,
  type SourcesConfig,
} from "../../packages/hub/src/program/sources-config.ts";
import {
  jiraKey,
  KEYS,
} from "../../packages/hub/src/program/source-breakers.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import {
  CLOUD_ID,
  JIRA_TOKEN,
  jiraConfig,
  PROJECT_ID,
} from "../packages/hub-jira-fixture.ts";
import {
  LINEAR_PARTITION,
  REPO,
  REPO_ID,
  TEAM,
  WORKSPACE,
} from "../packages/hub-linear-fixture.ts";
import { withoutRegistry } from "../packages/hub-sources-fixture.ts";
import { initial, recoveryFixture } from "./hub-storage-recovery-fixture.ts";
import { startOutbound } from "./hub-storage-outbound-fixture.ts";

const CLOUD_A = CLOUD_ID;
const CLOUD_B = "22222222-2222-3333-4444-555555555555";
const DEST_A = jiraBase({ cloudId: CLOUD_A });
const DEST_B = jiraBase({ cloudId: CLOUD_B });
const NEW_KEY_A = jiraKey({ cloudId: CLOUD_A });
const NEW_KEY_B = jiraKey({ cloudId: CLOUD_B });
const HOUR_MS = 3_600_000;
const NOW_MS = 1_760_000_000_000;
const WINDOW_START_MS = NOW_MS - (NOW_MS % HOUR_MS);
const CALLS_PER_HOUR = 137;
const ISSUE_ID = "20001";

type StateKind = "operator" | "automatic" | "budget-spent";
type WrittenUnder = "old" | "new" | "both";
type ConfigCloud = "same" | "changed" | "none";

const operatorRecord = (
  key: string,
  heldSinceAtMs = NOW_MS - 60_000,
): BreakerRecord => ({
  key,
  revision: 0,
  recoveryEpoch: 0,
  probeGeneration: 1,
  failures: 2,
  state: "operator",
  cause: "server-fault",
  heldSinceAtMs,
  nextProbeAtMs: null,
  probe: null,
});

const automaticRecord = (
  key: string,
  heldSinceAtMs = NOW_MS - 60_000,
  nextProbeAtMs = NOW_MS + 60_000,
): BreakerRecord => ({
  key,
  revision: 0,
  recoveryEpoch: 0,
  probeGeneration: 1,
  failures: 1,
  state: "open",
  cause: "server-fault",
  heldSinceAtMs,
  nextProbeAtMs,
  probe: null,
});

const closedRecord = (key: string): BreakerRecord => ({
  key,
  revision: 0,
  recoveryEpoch: 0,
  probeGeneration: 1,
  failures: 0,
  state: "closed",
  cause: null,
  heldSinceAtMs: null,
  nextProbeAtMs: null,
  probe: null,
});

const readyJiraResponse = () =>
  new Response(
    JSON.stringify({
      id: ISSUE_ID,
      key: "PROJ-1",
      fields: {
        project: { id: PROJECT_ID, key: "PROJ" },
        status: {
          name: "To Do",
          statusCategory: { key: "new" },
        },
        assignee: null,
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

const readyLinearResponse = () =>
  new Response(
    JSON.stringify({
      data: {
        organization: { id: WORKSPACE },
        issue: {
          id: "issue-1",
          team: { id: TEAM },
          state: { type: "unstarted" },
          assignee: null,
        },
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

function buildConfig(
  dir: string,
  cloud: ConfigCloud,
  breakers?: readonly { readonly key: string; readonly safeCheck: boolean }[],
): SourcesConfig {
  const raw = withoutRegistry(dir);
  const base = {
    ...raw,
    linear: { ...raw.linear, teamRepositories: { [TEAM]: REPO_ID } },
  };
  if (cloud === "none") return readSources(base);
  const tokenFile = join(dir, "jira-token");
  writeFileSync(tokenFile, `${JIRA_TOKEN}\n`, { mode: 0o600 });
  const cloudId = cloud === "same" ? CLOUD_A : CLOUD_B;
  return readSources({
    ...base,
    jira: {
      ...jiraConfig(tokenFile, { callsPerHour: CALLS_PER_HOUR }),
      cloudId,
    },
    ...(breakers ? { breakers } : {}),
  });
}

async function seedOutbound(
  hub: Awaited<ReturnType<typeof startOutbound>>["hub"],
  state: StateKind,
  written: WrittenUnder,
  clock: ReturnType<typeof createScriptedClock>,
  options: {
    readonly bothNewClosed?: boolean;
    readonly newTarget?: { readonly key: string; readonly destination: string };
    readonly oldUnits?: number | undefined;
    readonly newUnits?: number | undefined;
  } = {},
) {
  const newTarget = options.newTarget ?? {
    key: NEW_KEY_A,
    destination: DEST_A,
  };
  const oldTarget = { key: KEYS.jira, destination: DEST_A };

  if (state === "operator" || state === "automatic") {
    const makeHold = state === "operator" ? operatorRecord : automaticRecord;
    if (written === "old" || written === "both") {
      const res = await hub.decideBreaker(oldTarget, clock.wallMs, () => ({
        next: makeHold(oldTarget.key, NOW_MS - 120_000),
        answer: null,
      }));
      expect(res.ok).toBe(true);
    }
    if (written === "new" || written === "both") {
      const next =
        written === "both" && options.bothNewClosed
          ? closedRecord(newTarget.key)
          : makeHold(newTarget.key, NOW_MS - 60_000);
      const res = await hub.decideBreaker(newTarget, clock.wallMs, () => ({
        next,
        answer: null,
      }));
      expect(res.ok).toBe(true);
    }
    return;
  }

  // state === "budget-spent"
  if (written === "old" || written === "both") {
    const units =
      options.oldUnits ??
      (written === "both" ? Math.floor(CALLS_PER_HOUR / 2) : CALLS_PER_HOUR);
    const res = await hub.grantOutbound({
      ...oldTarget,
      windowStartAtMs: WINDOW_START_MS,
      limit: CALLS_PER_HOUR,
      atLeast: units,
      block: units,
      nowMs: NOW_MS,
    });
    expect(res).toEqual({
      ok: true,
      answer: { kind: "granted", units },
    });
  }
  if (written === "new" || written === "both") {
    const units =
      options.newUnits ??
      (written === "both"
        ? CALLS_PER_HOUR - Math.floor(CALLS_PER_HOUR / 2)
        : CALLS_PER_HOUR);
    const res = await hub.grantOutbound({
      ...newTarget,
      windowStartAtMs: WINDOW_START_MS,
      limit: CALLS_PER_HOUR,
      atLeast: units,
      block: units,
      nowMs: NOW_MS,
    });
    expect(res).toEqual({
      ok: true,
      answer: { kind: "granted", units },
    });
  }
}

async function openConnected(
  f: ReturnType<typeof recoveryFixture>,
  clock: ReturnType<typeof createScriptedClock>,
  config: SourcesConfig,
  customFetch: Fetch,
) {
  const process = await startOutbound(f, clock);
  const { hub } = process;
  if (config.jira) {
    await hub.addPartition(trackerPartition(jiraInstanceId(config.jira)));
  }
  await hub.addPartition(LINEAR_PARTITION);
  const intake = connectSources({
    config,
    secrets: readSourceSecrets(config),
    instanceId: initial.instanceId,
    storage: hub,
    clock,
    fetch: customFetch,
    onDefect: () => undefined,
  });
  if (config.jira) await intake.bindings.bind(PROJECT_ID, "operator", REPO);
  await intake.bindings.bind(TEAM, "operator", REPO);
  return { process, hub, intake };
}

const STATES: readonly StateKind[] = ["operator", "automatic", "budget-spent"];
const WRITTENS: readonly WrittenUnder[] = ["old", "new", "both"];
const CLOUDS: readonly ConfigCloud[] = ["same", "changed", "none"];

for (const state of STATES) {
  for (const written of WRITTENS) {
    for (const cloud of CLOUDS) {
      test(`matrix: ${state} x ${written} x ${cloud}`, async () => {
        using f = recoveryFixture();
        const clock = createScriptedClock({ wallMs: NOW_MS });
        {
          using seedProc = await startOutbound(f, clock);
          await seedOutbound(seedProc.hub, state, written, clock);
        }

        const breakers =
          cloud !== "none" && state === "operator"
            ? [{ key: KEYS.jira, safeCheck: false }]
            : undefined;
        const config = buildConfig(f.dir, cloud, breakers);
        const sentUrls: string[] = [];
        const { process, intake } = await openConnected(
          f,
          clock,
          config,
          async (url) => {
            const href = String(url);
            sentUrls.push(href);
            return href.includes("atlassian.com")
              ? readyJiraResponse()
              : readyLinearResponse();
          },
        );
        using _proc = process;

        if (cloud === "none") {
          expect(intake.issues?.jira).toBeUndefined();
          const healthBefore = intake.sourceHealth([
            REPO_ID,
          ]).hubCircuitBreakers;
          expect(healthBefore).toEqual({ complete: true, holds: [] });
          const start = await intake.issues?.linear?.startOf?.(
            TEAM,
            "issue-1",
            new AbortController().signal,
          );
          expect(start).toBe("ready");
          expect(sentUrls.filter((u) => u.includes("atlassian.com"))).toEqual(
            [],
          );
          expect(sentUrls).toHaveLength(1);
          expect(intake.sourceHealth([REPO_ID]).hubCircuitBreakers).toEqual({
            complete: true,
            holds: [],
          });
          return;
        }

        const activeKey = cloud === "same" ? NEW_KEY_A : NEW_KEY_B;
        const expectHeld = cloud === "same" && state !== "budget-spent";
        const expectSend = cloud === "changed";

        const healthBefore = intake.sourceHealth([REPO_ID]).hubCircuitBreakers;
        expect(healthBefore.complete).toBe(true);
        if (expectHeld) {
          expect(healthBefore.holds).toHaveLength(1);
          expect(healthBefore.holds[0]).toMatchObject({
            scopeId: activeKey,
            cause: "server-fault",
            recovery:
              state === "operator" ? { state: "operator" } : { state: "open" },
          });
        } else {
          expect(healthBefore.holds).toEqual([]);
        }

        const start = await intake.issues?.jira?.startOf?.(
          PROJECT_ID,
          ISSUE_ID,
          new AbortController().signal,
        );
        if (expectSend) {
          expect(start).toBe("ready");
          expect(sentUrls).toHaveLength(1);
          expect(sentUrls[0]).toContain(`/ex/jira/${CLOUD_B}/`);
        } else {
          expect(start).toBeUndefined();
          expect(sentUrls).toHaveLength(0);
        }

        const healthAfter = intake.sourceHealth([REPO_ID]).hubCircuitBreakers;
        expect(healthAfter.complete).toBe(true);
        if (expectHeld) {
          expect(healthAfter.holds).toHaveLength(1);
          expect(healthAfter.holds[0]).toMatchObject({
            scopeId: activeKey,
            recovery:
              state === "operator" ? { state: "operator" } : { state: "open" },
          });
        } else {
          expect(healthAfter.holds).toEqual([]);
        }
      });
    }
  }
}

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

test("same cloudId: automatic hold carried over from old key clears cleanly once a recovery probe succeeds", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock({ wallMs: NOW_MS });
  {
    using seedProc = await startOutbound(f, clock);
    await seedOutbound(seedProc.hub, "automatic", "old", clock);
  }
  const config = buildConfig(f.dir, "same");
  let sent = 0;
  const { process, intake } = await openConnected(
    f,
    clock,
    config,
    async (url) => {
      sent += 1;
      return String(url).includes("/myself")
        ? new Response(JSON.stringify({ timeZone: "UTC" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        : readyJiraResponse();
    },
  );
  using _proc = process;

  // Held initially: start check sends nothing.
  expect(
    await intake.issues?.jira?.startOf?.(
      PROJECT_ID,
      ISSUE_ID,
      new AbortController().signal,
    ),
  ).toBeUndefined();
  expect(sent).toBe(0);
  expect(intake.sourceHealth([REPO_ID]).hubCircuitBreakers.holds).toHaveLength(
    1,
  );

  // Advance past nextProbeAtMs so the Hub probe scheduler recovers the site.
  await using _running = intake.start();
  for (let step = 0; step < 40; step += 1) {
    await clock.advance(5_000);
    await Bun.sleep(5);
    if (intake.sourceHealth([REPO_ID]).hubCircuitBreakers.holds.length === 0)
      break;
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
  using f = recoveryFixture();
  const clock = createScriptedClock({ wallMs: NOW_MS });
  {
    using seedProc = await startOutbound(f, clock);
    await seedOutbound(seedProc.hub, "automatic", "both", clock, {
      bothNewClosed: true,
    });
  }
  const config = buildConfig(f.dir, "same");
  let sent = 0;
  const { process, intake } = await openConnected(
    f,
    clock,
    config,
    async (url) => {
      sent += 1;
      return String(url).includes("/myself")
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
  for (let step = 0; step < 40; step += 1) {
    await clock.advance(5_000);
    await Bun.sleep(5);
    if (intake.sourceHealth([REPO_ID]).hubCircuitBreakers.holds.length === 0)
      break;
  }
  expect(intake.sourceHealth([REPO_ID]).hubCircuitBreakers).toEqual({
    complete: true,
    holds: [],
  });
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
