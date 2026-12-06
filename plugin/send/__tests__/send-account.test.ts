import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeLine } from "../../dispatch/lib/line-store.ts";
import { closeStateDb, stateDb, statePath } from "../../dispatch/lib/state.ts";
import { sendWorld } from "./send-fixtures.ts";

const ADDRESS = "account@host#router";
const AT = "2026-11-06T08:00:00.000Z";

function world() {
  const w = sendWorld();
  const directory = join(w.home, ".jig");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "dispatch.yaml"),
    `repositories: []
accounts:
  - name: router
    kind: provider
    harness: claude-code
    provider: openrouter
    base_url: https://openrouter.ai/api
    credential: op://test/router/key
    spend_cap: {daily: "20.00"}
credential_command: [credential-fixture]
`,
  );
  return w;
}

test("plans and queues account commands locally, even outside a checkout", async () => {
  const w = world();
  try {
    const dry = await w.send([ADDRESS, "retest", "--dry-run"], w.home);
    expectSpawnExit(dry, 0);
    expect(dry.stdout).toContain("the dispatcher's next tick");
    expect(existsSync(statePath(w.state))).toBe(false);

    for (const verb of ["retest", "clear"]) {
      const sent = await w.send([ADDRESS, verb], w.home);
      expectSpawnExit(sent, 0);
      expect(sent.stdout).toContain(statePath(w.state));
      expect(
        stateDb(w.state).query("SELECT request FROM account_credentials").all(),
      ).toEqual([{ request: verb }]);
    }
    expect(existsSync(statePath(w.state))).toBe(true);
    expect(w.calls()).toEqual([]);
  } finally {
    closeStateDb(w.state);
    w.close();
  }
});

test("refuses account commands from dispatched sessions and refuses unknown accounts", async () => {
  const w = world();
  try {
    const unknown = await w.send(["account@host#unknown", "clear"], w.home);
    expectSpawnExit(unknown, 1);
    expect(unknown.stderr).toContain("no provider account named unknown");
    w.env.JIG_LAUNCH = "20261106T080000Z-abcdef12";
    for (const verb of ["retest", "clear"]) {
      const result = await w.send([ADDRESS, verb], w.home);
      expectSpawnExit(result, 1);
      expect(result.stderr).toContain("was started by the line");
    }
    expect(existsSync(statePath(w.state))).toBe(false);
  } finally {
    w.close();
  }
});

test("asks for the latest credential need on a configured account, including before the first tick", async () => {
  const w = world();
  try {
    const idle = await w.ask([ADDRESS, "--json"], w.home);
    expectSpawnExit(idle, 0);
    expect(JSON.parse(idle.stdout)).toMatchObject({
      address: ADDRESS,
      holder: "none",
      waitsOn: "none",
    });
    expect(existsSync(statePath(w.state))).toBe(false);
    writeLine(
      {
        version: 1,
        runId: "2026-11-06T08-00-00-000Z-1-aaaaaaaa",
        startedAt: AT,
        finishedAt: AT,
        exitStatus: 0,
        apply: true,
        applyWithheld: null,
        intervalMs: 300_000,
        longestTickMs: 60_000,
        plugin: "1.2.3",
        accounts: [],
        lastAccount: null,
        sessions: [],
        needs: [
          {
            cause: "account-credential-command",
            stage: "steer",
            repo: "host",
            target: "account router",
            pr: null,
            item: null,
            url: null,
            title: null,
            since: AT,
            reason: "the credential command exited 1",
            decisions: [],
            notified: null,
            workspaces: [],
          },
        ],
        queue: [],
        repos: [],
      },
      "{}",
      w.state,
    );
    const active = await w.ask([ADDRESS, "--json"], w.home);
    expectSpawnExit(active, 0);
    expect(JSON.parse(active.stdout)).toMatchObject({
      state: "needs attention",
      waitsOn: {
        needAct: "Investigate",
        why: "the credential command exited 1",
      },
    });
    expect(w.calls()).toEqual([]);
  } finally {
    closeStateDb(w.state);
    w.close();
  }
});
