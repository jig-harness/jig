// Scope: Jira outbound breaker and hourly budget key carry-over across the
// legacy `jira-reads` key and site-scoped `jira-reads.<cloudId>` keys on both
// SQLite and PostgreSQL: operator hold, automatic hold, and hourly grants
// across {old, new, both} x {same cloudId, changed cloudId, none}.
import { expect, test } from "bun:test";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import { KEYS } from "../../packages/hub/src/program/source-breakers.ts";
import { PROJECT_ID } from "../packages/hub-jira-fixture.ts";
import { REPO_ID, TEAM } from "../packages/hub-linear-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";
import { startOutbound } from "./hub-storage-outbound-fixture.ts";
import {
  CLOUD_B,
  type ConfigCloud,
  ISSUE_ID,
  NEW_KEY_A,
  NEW_KEY_B,
  NOW_MS,
  STATES,
  type WrittenUnder,
  buildConfig,
  jiraStartOf,
  linearStartOf,
  openConnected,
  readyJiraResponse,
  readyLinearResponse,
  seedOutbound,
} from "./hub-storage-jira-keys-fixture.ts";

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
            return new URL(href).hostname === "api.atlassian.com"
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
          const start = await linearStartOf(intake)(
            TEAM,
            "issue-1",
            new AbortController().signal,
          );
          expect(start).toBe("ready");
          expect(
            sentUrls.filter((u) => new URL(u).hostname === "api.atlassian.com"),
          ).toEqual([]);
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

        const start = await jiraStartOf(intake)(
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
