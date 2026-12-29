// Jira's outbound breakers and hourly budgets under the legacy `jira-reads` key
// and under the site's own key, and a Hub whose sources start on them.
import { strict as assert } from "node:assert";
import { expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Fetch } from "../../packages/hub/src/adapters/sources/http.ts";
import type { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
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
import { accepted } from "./hub-storage-fixture.ts";
import {
  initial,
  type recoveryFixture,
} from "./hub-storage-recovery-fixture.ts";
import { startOutbound } from "./hub-storage-outbound-fixture.ts";

const CLOUD_A = CLOUD_ID;
export const CLOUD_B = "22222222-2222-3333-4444-555555555555";
export const DEST_A = jiraBase({ cloudId: CLOUD_A });
export const DEST_B = jiraBase({ cloudId: CLOUD_B });
export const NEW_KEY_A = jiraKey({ cloudId: CLOUD_A });
export const NEW_KEY_B = jiraKey({ cloudId: CLOUD_B });
const HOUR_MS = 3_600_000;
export const NOW_MS = 1_760_000_000_000;
export const WINDOW_START_MS = NOW_MS - (NOW_MS % HOUR_MS);
export const CALLS_PER_HOUR = 137;
export const ISSUE_ID = "20001";

type StateKind = "operator" | "automatic" | "budget-spent";
export type WrittenUnder = "old" | "new" | "both";
export type ConfigCloud = "same" | "changed" | "none";

export const operatorRecord = (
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

export const automaticRecord = (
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

export const closedRecord = (key: string): BreakerRecord => ({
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

export const readyJiraResponse = () =>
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

export const readyLinearResponse = () =>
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

export function buildConfig(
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

type OutboundHub = Awaited<ReturnType<typeof startOutbound>>["hub"];
interface Target {
  readonly key: string;
  readonly destination: string;
}
interface SeedOptions {
  readonly bothNewClosed?: boolean;
  readonly newTarget?: Target;
  readonly oldUnits?: number | undefined;
  readonly newUnits?: number | undefined;
}
const OLD_TARGET: Target = { key: KEYS.jira, destination: DEST_A };

async function seedHolds(
  hub: OutboundHub,
  state: Exclude<StateKind, "budget-spent">,
  written: WrittenUnder,
  clock: ReturnType<typeof createScriptedClock>,
  newTarget: Target,
  options: SeedOptions,
) {
  const makeHold = state === "operator" ? operatorRecord : automaticRecord;
  if (written === "old" || written === "both") {
    const res = await hub.decideBreaker(OLD_TARGET, clock.wallMs, () => ({
      next: makeHold(OLD_TARGET.key, NOW_MS - 120_000),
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
}

async function seedSpentBudget(
  hub: OutboundHub,
  written: WrittenUnder,
  newTarget: Target,
  options: SeedOptions,
) {
  if (written === "old" || written === "both") {
    const units =
      options.oldUnits ??
      (written === "both" ? Math.floor(CALLS_PER_HOUR / 2) : CALLS_PER_HOUR);
    const res = await hub.grantOutbound({
      ...OLD_TARGET,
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

export async function seedOutbound(
  hub: OutboundHub,
  state: StateKind,
  written: WrittenUnder,
  clock: ReturnType<typeof createScriptedClock>,
  options: SeedOptions = {},
) {
  const newTarget = options.newTarget ?? {
    key: NEW_KEY_A,
    destination: DEST_A,
  };
  if (state === "budget-spent")
    await seedSpentBudget(hub, written, newTarget, options);
  else await seedHolds(hub, state, written, clock, newTarget, options);
}

export async function openConnected(
  f: ReturnType<typeof recoveryFixture>,
  clock: ReturnType<typeof createScriptedClock>,
  config: SourcesConfig,
  customFetch: Fetch,
) {
  const process = await startOutbound(f, clock);
  try {
    const { hub } = process;
    if (config.jira) {
      expect(
        await hub.addPartition(trackerPartition(jiraInstanceId(config.jira))),
      ).toEqual(accepted);
    }
    expect(await hub.addPartition(LINEAR_PARTITION)).toEqual(accepted);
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
  } catch (error) {
    process[Symbol.dispose]();
    throw error;
  }
}

type ConnectedIntake = Awaited<ReturnType<typeof openConnected>>["intake"];

/** Returns the wired Jira `startOf` method, failing loudly if missing. */
export function jiraStartOf(intake: ConnectedIntake) {
  const startOf = intake.issues?.jira?.startOf;
  assert(startOf, "expected Jira issue source startOf");
  return startOf;
}

/** Returns the wired Linear `startOf` method, failing loudly if missing. */
export function linearStartOf(intake: ConnectedIntake) {
  const startOf = intake.issues?.linear?.startOf;
  assert(startOf, "expected Linear issue source startOf");
  return startOf;
}

export const STATES: readonly StateKind[] = [
  "operator",
  "automatic",
  "budget-spent",
];
