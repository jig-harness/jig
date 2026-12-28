// Scope: `tools/hub-install/jira.ts` killed at each of its steps: the Hub never
// reads Jira without a sign-in, no secret is left where it must not be, and the
// same command, run again, ends as if it had not been stopped.
import { expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  type Machine,
  NEW_ACCOUNT,
  withJiraMachines,
} from "./jira-install-fixture.ts";
import { HUB_ACCOUNT } from "./jira-sign-in-fixture.ts";

const AT_ONCE = 6;

/** The files of the machine without what differs at each sign-in. */
function comparable(one: Machine) {
  const files = Object.entries(one.installed()).map(([name, text]) => [
    name,
    /(?:sign-in\.json|status\.json|token)$/.test(name)
      ? text.split(" ")[0]
      : text.replaceAll(one.root, "").replaceAll(/planted-[\w-]+/g, "secret"),
  ]);
  return Object.fromEntries(files);
}

/** Runs `command` on one machine to its end, and on a new one for each step up
 * to that step, and then again. */
async function killAtEachStep(
  machine: () => Machine,
  prepare: (one: Machine) => Promise<unknown>,
  command: (one: Machine) => Parameters<Machine["run"]>,
  between: (one: Machine, stderr: string) => void,
  killed: "installer" | "consent" = "installer",
  then?: (one: Machine) => Promise<void>,
) {
  const prefix = killed === "consent" ? "JIG_TEST_CONSENT" : "JIG_TEST";
  const whole = machine();
  await prepare(whole);
  const steps = join(whole.root, "steps");
  const [args, options] = command(whole);
  const ran = await whole.run(args, {
    ...options,
    env: { [`${prefix}_STEPS_FILE`]: steps },
  });
  expectSpawnExit(ran, 0);
  const end = comparable(whole);
  const count = readFileSync(steps, "utf8").trim().split("\n").length;
  expect(count).toBeGreaterThan(20);

  async function killAt(step: number) {
    const one = machine();
    await prepare(one);
    const [again, rest] = command(one);
    const stopped = await one.run(again, {
      ...rest,
      env: { [`${prefix}_KILL_AT`]: String(step) },
    });
    if (killed === "installer") expect(stopped.signalCode).toBe("SIGKILL");
    else expectSpawnExit(stopped, 2);
    between(one, stopped.stderr);
    if (then) {
      await then(one);
      rmSync(one.root, { recursive: true });
      return;
    }
    const finished = await one.run(again, rest);
    expectSpawnExit(finished, 0);
    if (killed === "consent") {
      // As the timer does: what the stop left of the new token goes.
      expectSpawnExit(await one.run(["on"]), 0);
      expect({ step, live: one.jira.isLive(one.token() ?? "") }).toEqual({
        step,
        live: true,
      });
    }
    expect({ step, files: comparable(one) }).toEqual({ step, files: end });
    const said = [stopped, finished].map((run) => run.stdout + run.stderr);
    expect(one.leaked(said.join())).toEqual([]);
    rmSync(one.root, { recursive: true });
  }
  let next = 1;
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      while (next <= count) await killAt(next++);
    }),
  );
}

/** One of the two accounts has the sign-in, whole. */
function expectOneAccount(one: Machine) {
  const { accountId, clientId } = one.signIn();
  expect([
    [HUB_ACCOUNT, "read-client"],
    [NEW_ACCOUNT, "next-client"],
  ]).toContainEqual([accountId, clientId]);
}

const on = async (one: Machine) => {
  expectSpawnExit(await one.run(["on", one.settings()]), 0);
};

/** The Hub's settings name Jira only once an account was taken. */
function expectSignInFirst(one: Machine) {
  const { sources } = JSON.parse(readFileSync(one.hubConfig, "utf8"));
  if (sources.jira !== undefined) expect(one.hasSignIn()).toBe(true);
}

test("setting Jira up goes on after a stop at any step", async () => {
  await withJiraMachines(async (machine) => {
    await killAtEachStep(
      machine,
      async () => undefined,
      (one) => [["on", one.settings()]],
      expectSignInFirst,
    );
  });
}, 240_000);

test("Jira is taken away whole after a stop of its setup at any step", async () => {
  await withJiraMachines(async (machine) => {
    const empty = comparable(machine());
    await killAtEachStep(
      machine,
      async () => undefined,
      (one) => [["on", one.settings()]],
      () => undefined,
      "installer",
      async (one) => {
        expectSpawnExit(await one.run(["off"]), 0);
        expect(comparable(one)).toEqual(empty);
      },
    );
  });
}, 240_000);

test("taking Jira away goes on after a stop at any step", async () => {
  await withJiraMachines(async (machine) => {
    await killAtEachStep(
      machine,
      on,
      () => [["off"]],
      () => undefined,
    );
  });
}, 240_000);

for (const killed of ["installer", "consent"] as const)
  test(`a change of the account goes on after a stop of the ${killed} at any step`, async () => {
    await withJiraMachines(async (machine) => {
      await killAtEachStep(
        machine,
        on,
        (one) => [
          ["change-account", one.settings("next"), HUB_ACCOUNT],
          { as: NEW_ACCOUNT, client: "next" },
        ],
        (one, stderr) => {
          expectOneAccount(one);
          if (killed === "consent")
            expect(stderr).toContain(
              one.signIn().accountId === NEW_ACCOUNT
                ? "The new account is taken, and the change is not finished"
                : "The Hub goes on as before",
            );
        },
        killed,
      );
    });
  }, 240_000);
