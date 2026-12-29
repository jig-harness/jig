// Scope: `tools/hub-install/jira.ts` killed at each of its steps: the Hub never
// reads Jira without a sign-in, no secret is left where it must not be, and the
// same command, run again, ends as if it had not been stopped.
import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tokenDigestOf } from "@jig/protocol/token-file";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  type Machine,
  NEW_ACCOUNT,
  withJiraMachines,
} from "./jira-install-fixture.ts";
import { HUB_ACCOUNT, LIFE_MS } from "./jira-sign-in-fixture.ts";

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
      // The Hub has the token that came with the sign-in, and none that a stop
      // left there.
      const token = one.token() ?? "";
      expect({
        step,
        live: one.jira.isLive(token),
        digest: tokenDigestOf(token),
      }).toEqual({ step, live: true, digest: one.signIn().tokenDigest });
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

test("a third app after a change that was stopped leaves one account signed in", async () => {
  await withJiraMachines(async (machine) => {
    const change = (one: Machine) =>
      [
        ["change-account", one.settings("next"), HUB_ACCOUNT],
        { as: NEW_ACCOUNT, client: "next" },
      ] satisfies Parameters<Machine["run"]>;
    await killAtEachStep(
      machine,
      on,
      change,
      expectOneAccount,
      "installer",
      async (one) => {
        const held = one.signIn();
        const third = await one.run(
          ["change-account", one.settings("other"), HUB_ACCOUNT],
          { as: NEW_ACCOUNT, client: "other" },
        );
        if (held.accountId === HUB_ACCOUNT) {
          // Nobody had taken the change that was stopped.
          expectSpawnExit(third, 0);
          expect(one.signIn()).toMatchObject({
            accountId: NEW_ACCOUNT,
            clientId: "other-client",
            earlierAccounts: [HUB_ACCOUNT],
          });
        } else {
          expectSpawnExit(third, 2);
          expect(one.signIn()).toEqual(held);
          const [args, options] = change(one);
          await one.run(args, options);
          expect(one.signIn().clientId).toBe("next-client");
        }
        expectSpawnExit(await one.run(["on"]), 0);
        expect(one.jira.isLive(one.token() ?? "")).toBe(true);
        expect(one.leaked(third.stdout + third.stderr)).toEqual([]);
      },
    );
  });
}, 240_000);

/** What the installer's folder still holds of the app or of an account. */
const secretsLeft = (one: Machine) =>
  Object.entries(one.files())
    .filter(([name]) => name.startsWith("sign-ins/"))
    .filter(([, text]) => /planted-/.test(text))
    .map(([name]) => name);

test("Jira is taken away with its settings lost after a stop, and not while a secret is left", async () => {
  await withJiraMachines(async (machine) => {
    const ends = { well: 0, told: 0 };
    await killAtEachStep(
      machine,
      async () => undefined,
      (one) => [["on", one.settings()]],
      (one) =>
        rmSync(join(one.layout.etcDir, "jira-read.json"), { force: true }),
      "installer",
      async (one) => {
        const off = await one.run(["off"]);
        const left = secretsLeft(one);
        if (off.exitCode === 0) expect(left).toEqual([]);
        else expect(off.stderr).toContain("-read is still here");
        ends[off.exitCode === 0 ? "well" : "told"] += 1;
        expect(one.leaked(off.stdout + off.stderr)).toEqual([]);
      },
    );
    expect(ends.well).toBeGreaterThan(0);
    expect(ends.told).toBeGreaterThan(0);
  });
}, 240_000);

test("a disk that is full from any write on leaves no secret that off does not end or name", async () => {
  await withJiraMachines(async (machine) => {
    const empty = comparable(machine());
    const full = (write: number) => ({
      env: { JIG_TEST_FULL_FROM_WRITE: String(write) },
    });
    // Setting up: every write that fails, until one run needs no more writes.
    let write = 1;
    for (let isDone = false; !isDone; write += 1) {
      const one = machine();
      const ran = await one.run(["on", one.settings()], full(write));
      isDone = ran.exitCode === 0;
      if (!isDone) {
        expectSignInFirst(one);
        // Taking away on the disk that is still full.
        const off = await one.run(["off"], full(1));
        if (off.exitCode === 0) expect(secretsLeft(one)).toEqual([]);
        expectSpawnExit(await one.run(["off"]), 0);
        expect(comparable(one)).toEqual(empty);
        expect(one.leaked(ran.stderr + off.stderr)).toEqual([]);
      }
      rmSync(one.root, { recursive: true });
    }
    expect(write).toBeGreaterThan(5);

    // Taking away what stands, on a disk that takes nothing.
    const one = machine();
    await on(one);
    const off = await one.run(["off"], full(1));
    expectSpawnExitNot(off, 0);
    expect(secretsLeft(one)).toEqual([]);
    expectSpawnExit(await one.run(["off"]), 0);
    expect(comparable(one)).toEqual(empty);
  });
}, 240_000);

const secretOf = (one: Machine) =>
  readFileSync(join(one.folder, "client-secret"), "utf8").trim();

/** The settings of an app with a secret that Atlassian does not know. */
function mistyped(one: Machine, client: "read" | "next"): string {
  const file = one.settings(client);
  writeFileSync(join(one.root, `${client}-secret`), "planted-no-secret\n");
  return file;
}

/** The sign-in renews with the secret that is here, also once its token ends. */
async function expectRenews(one: Machine) {
  one.jira.offsetMs += LIFE_MS;
  expectSpawnExit(await one.run(["renew"]), 0);
  expect(one.jira.isLive(one.token() ?? "")).toBe(true);
}

for (const killed of ["installer", "consent"] as const)
  test(`a mistyped secret never replaces the one of a new account that is kept, after a stop of the ${killed}`, async () => {
    await withJiraMachines(async (machine) => {
      const asNew = { as: NEW_ACCOUNT, client: "next" } as const;
      await killAtEachStep(
        machine,
        on,
        (one) => [
          ["change-account", one.settings("next"), HUB_ACCOUNT],
          { ...asNew },
        ],
        () => undefined,
        killed,
        async (one) => {
          const isKept = one.signIn().accountId === NEW_ACCOUNT;
          const wrong = await one.run(
            ["change-account", mistyped(one, "next"), HUB_ACCOUNT],
            asNew,
          );
          expectSpawnExit(wrong, 2);
          expect(wrong.stderr).toContain(
            isKept ? "that one stays" : "The Hub goes on as before",
          );
          expect(secretOf(one)).toBe(
            one.jira.clients[isKept ? "next" : "read"].secret,
          );
          await expectRenews(one);
          const right = await one.run(
            ["change-account", one.settings("next"), HUB_ACCOUNT],
            asNew,
          );
          expectSpawnExit(right, 0);
          expect(secretOf(one)).toBe(one.jira.clients.next.secret);
          await expectRenews(one);
        },
      );
    });
  }, 240_000);

test("the app's secret changes only for one that Atlassian takes", async () => {
  await withJiraMachines(async (machine) => {
    const one = machine();
    await on(one);
    const before = one.installed();
    const wrong = await one.run(["on", mistyped(one, "read")]);
    expectSpawnExit(wrong, 2);
    expect(wrong.stderr).toContain("The app's secret stays the one before");
    expect(one.installed()).toEqual(before);
    await expectRenews(one);
  });
}, 60_000);

for (const killed of ["installer", "consent"] as const)
  test(`a change of the app's secret goes on after a stop of the ${killed} at any step`, async () => {
    const first = new Map<Machine, string>();
    await withJiraMachines(async (machine) => {
      await killAtEachStep(
        machine,
        async (one) => {
          await on(one);
          first.set(one, one.signIn().refreshToken);
          one.jira.clients.read.secret = `planted-${crypto.randomUUID()}`;
        },
        (one) => [["on", one.settings()]],
        () => undefined,
        killed,
        async (one) => {
          // Another secret than the one that the stopped run had.
          const held = secretOf(one);
          if (one.signIn().refreshToken !== first.get(one))
            expect(held).toBe(one.jira.clients.read.secret);
          const wrong = await one.run(["on", mistyped(one, "read")]);
          expectSpawnExit(wrong, 2);
          expect(secretOf(one)).toBe(held);
          const again = await one.run(["on", one.settings()]);
          expectSpawnExit(again, 0);
          expect(secretOf(one)).toBe(one.jira.clients.read.secret);
          expect(existsSync(join(one.folder, "new-client-secret"))).toBe(false);
          await expectRenews(one);
        },
      );
    });
  }, 240_000);

test("a change of the app's secret on a full disk keeps the secret that the sign-in needs", async () => {
  await withJiraMachines(async (machine) => {
    let write = 1;
    for (let isDone = false; !isDone; write += 1) {
      const one = machine();
      await on(one);
      const { refreshToken } = one.signIn();
      one.jira.clients.read.secret = `planted-${crypto.randomUUID()}`;
      const ran = await one.run(["on", one.settings()], {
        env: { JIG_TEST_FULL_FROM_WRITE: String(write) },
      });
      isDone = ran.exitCode === 0;
      if (one.signIn().refreshToken !== refreshToken) await expectRenews(one);
      expectSpawnExit(await one.run(["on", one.settings()]), 0);
      expect(secretOf(one)).toBe(one.jira.clients.read.secret);
      await expectRenews(one);
      rmSync(one.root, { recursive: true });
    }
    expect(write).toBeGreaterThan(4);
  });
}, 240_000);
