// What holds the dispatcher's loop together where no hub is involved: the
// systemd unit that ends whatever the dispatcher leaves, the lease that runs
// out without an answer, the issue that is not one to work on, and the
// configuration a person writes.
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  EnrollmentFailure,
  HubRefusal,
} from "../../packages/protocol/src/enrollment-failure.ts";
import {
  parseHostConfig,
  type Runner,
} from "../../packages/dispatcher/src/host/config.ts";
import type { Grant, Renewal } from "../../packages/dispatcher/src/host/hub.ts";
import { readOpenIssue } from "../../packages/dispatcher/src/host/issue.ts";
import { keepLease } from "../../packages/dispatcher/src/host/lease.ts";
import {
  endLeftover,
  holdAlone,
  IN_UNIT,
  nameProcess,
  ProgramFailed,
  StillRunning,
  ToolFailed,
} from "../../packages/dispatcher/src/host/process.ts";
import {
  CLAUDE_SIGN_IN,
  openRunners,
  type Skip,
} from "../../packages/dispatcher/src/host/runners.ts";
import { reportLimit } from "../../packages/dispatcher/src/host/quotas.ts";
import { openSeats } from "../../packages/dispatcher/src/host/seats.ts";
import { hostUnit } from "../../packages/dispatcher/src/host/unit.ts";
import {
  eventually,
  hasUserManager,
  unitProperties,
} from "./dispatcher-host-fixture.ts";
import { isAlive } from "./harness/session.ts";
import {
  fixtureUnitLimits,
  startGuardedUnit,
} from "./package-test-unit-owner.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "jig-unit-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const RUNNER = {
  name: "claude",
  kind: "claude",
  model: "claude-sonnet-5-5",
  procedure: "do-item",
  minutes: 60,
  slots: 2,
};

const runnersWith = (...slots: number[]) =>
  slots.map((count, index) => ({
    ...RUNNER,
    kind: "claude" as const,
    name: "ab"[index] ?? "",
    slots: count,
  })) as [Runner, Runner];

const script = (name: string, body: string) => {
  const file = join(scratch, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
};

const run = (...command: string[]) => {
  const child = Bun.spawnSync(command);
  return {
    exitCode: child.exitCode,
    stdout: child.stdout.toString(),
    stderr: child.stderr.toString(),
  };
};

describe("the unit", () => {
  test("starts exactly the command it is given", () => {
    const unit = hostUnit(
      ["/opt/a b/bun", 'x"y', "50%", "$HOME", "a\\b"],
      "/home/a b/50%/agent.env",
    );
    expect(unit).toContain("EnvironmentFile=-/home/a b/50%%/agent.env\n");
    expect(unit).toContain(
      'ExecStart="/opt/a b/bun" "x\\"y" "50%%" "$$HOME" "a\\\\b"\n',
    );
  });

  // The properties are the unit's own; only the command is another.
  test.skipIf(!hasUserManager)(
    "ends what left the dispatcher's group when the dispatcher is killed, and starts it again",
    async () => {
      const pids = join(scratch, "pids");
      const program = script(
        "main",
        // The second process leaves the session and ignores being asked to end.
        `setsid sh -c 'trap "" TERM; echo "left $$" >> ${pids}; while :; do sleep 1; done' &\necho "main $$" >> ${pids}\nwhile :; do sleep 1; done`,
      );
      const properties = unitProperties();
      expect(properties).toContain("KillMode=mixed");
      const name = `jig-unit-test-${crypto.randomUUID()}.service`;
      using _owner = startGuardedUnit(
        name,
        { directory: scratch, program },
        (dependencies) => {
          const started = run(
            "systemd-run",
            "--user",
            "--quiet",
            "--collect",
            `--unit=${name}`,
            ...[...properties, ...dependencies, ...fixtureUnitLimits].flatMap(
              (property) => ["-p", property],
            ),
            program,
          );
          expectSpawnExit(started, 0, "systemd-run");
        },
      );
      const seen = (who: string) =>
        readFileSync(pids, "utf8")
          .split("\n")
          .filter((line) => line.startsWith(who))
          .map((line) => Number(line.split(" ")[1]));
      writeFileSync(pids, "", { flag: "a" });
      try {
        const left = await eventually(
          "a process that left",
          () => seen("left")[0],
        );
        const main = await eventually(
          "the main process",
          () => seen("main")[0],
        );
        process.kill(main, "SIGKILL");
        await eventually("the end of what was left", () => !isAlive(left));
        // Only then is there a new one.
        await eventually("a new main process", () => seen("main")[1]);
      } finally {
        run("systemctl", "--user", "stop", name);
        run("systemctl", "--user", "reset-failed", name);
      }
      expect([...seen("main"), ...seen("left")].filter(isAlive)).toEqual([]);
    },
    60_000,
  );
});

describe("the one dispatcher of a hub", () => {
  test("keeps every other one out until it ends", () => {
    const path = join(scratch, "hub.lock");
    const first = holdAlone(path);
    expect(() => holdAlone(path)).toThrow(StillRunning);
    first[Symbol.dispose]();
    holdAlone(path)[Symbol.dispose]();
  });
});

describe("a harness an earlier dispatcher left", () => {
  const clock = { now: () => 0, sleep: (ms: number) => Bun.sleep(ms) };
  const start = async (ignores: string) => {
    const file = join(scratch, "ready");
    rmSync(file, { force: true });
    const child = Bun.spawn([
      script(
        "left",
        `${ignores}\ntouch '${file}'\nwhile :; do sleep 0.1; done`,
      ),
    ]);
    await eventually("the process", () => existsSync(file));
    const name = nameProcess(child.pid);
    if (!name) throw new ProgramFailed("the process ended");
    return { child, name };
  };

  test("is asked to end, and another process under its number is left alone", async () => {
    const { child, name } = await start("");
    await endLeftover({ ...name, start: "another" }, 200, clock);
    expect(isAlive(child.pid)).toBe(true);
    await endLeftover(name, 5_000, clock);
    expect(isAlive(child.pid)).toBe(false);
  });

  test("that has to be killed leaves the rest to the unit", async () => {
    const { child, name } = await start("trap '' TERM");
    await expect(endLeftover(name, 300, clock)).rejects.toThrow(StillRunning);
    await child.exited;
    expect(isAlive(child.pid)).toBe(false);
  });
});

describe("a lease", () => {
  const clock = {
    now: () => Temporal.Now.instant().epochMilliseconds,
    sleep: () => Promise.resolve(),
  };
  /** A lease that leaves the cleanup its time for another 50 ms. */
  const grant = () =>
    ({ leaseId: "l", endsAtMs: clock.now() + 30_050 }) as Grant;

  async function stopOf(renew: () => Promise<Renewal>, asksNow = false) {
    const { promise, resolve } = Promise.withResolvers<string>();
    await using lease = keepLease({ renew }, clock, grant(), resolve);
    if (asksNow) lease.renewNow();
    return await promise;
  }

  test("that the hub does not renew ends the work before it runs out", async () => {
    const silent = () =>
      Promise.reject(new EnrollmentFailure("hub-unreachable", "No answer"));
    expect(await stopOf(silent)).toBe("lease-expired");
    expect(await stopOf(silent, true)).toBe("lease-expired");
  });

  test("that runs out while the hub is asked ends the work first", async () => {
    const late = async (): Promise<Renewal> => {
      await Bun.sleep(300);
      return {
        leaseId: "l",
        status: "renewed",
        endsAtMs: clock.now() + 90_000,
      };
    };
    expect(await stopOf(late, true)).toBe("lease-expired");
  });

  test("is asked for again when a stop comes during a renewal", async () => {
    const { promise: stopped, resolve } = Promise.withResolvers<string>();
    const asked = Promise.withResolvers<void>();
    let asks = 0;
    const renew = async (): Promise<Renewal> => {
      asks += 1;
      const endsAtMs = clock.now() + 90_000;
      if (asks > 1) return { leaseId: "l", status: "work-stopped", endsAtMs };
      asked.resolve();
      await Bun.sleep(20);
      return { leaseId: "l", status: "renewed", endsAtMs };
    };
    await using lease = keepLease({ renew }, clock, grant(), resolve);
    lease.renewNow();
    await asked.promise;
    lease.renewNow();
    expect(await stopped).toBe("work-stopped");
  });

  /** One renewal's answer, and the lease after it. */
  async function after(
    answer: Omit<Renewal, "leaseId" | "endsAtMs">,
    endsInMs: number,
    hasWorker = true,
  ) {
    let stopped: string | undefined;
    const asked = Promise.withResolvers<void>();
    const renew = (): Promise<Renewal> => {
      queueMicrotask(asked.resolve);
      const endsAtMs = clock.now() + endsInMs;
      return Promise.resolve({ leaseId: "l", endsAtMs, ...answer });
    };
    await using lease = keepLease({ renew }, clock, grant(), (reason) => {
      stopped ??= reason;
    });
    if (!hasWorker) lease.workerEnded();
    lease.renewNow();
    await asked.promise;
    // Longer than the worker would have had without the answer.
    await Bun.sleep(100);
    return { stopped, obstacle: lease.obstacle() };
  }

  test("of held work stays, and the attempt may not act", async () => {
    expect(
      await after({ status: "work-stopped", stopReason: "hold" }, 90_000),
    ).toEqual({ stopped: undefined, obstacle: "hold" });
    expect(
      await after({ status: "work-stopped", stopReason: "stop" }, 0),
    ).toMatchObject({ stopped: "work-stopped" });
  });

  test.each(["lease-expired", "quarantine-active"] as const)(
    "that is %s ends a worker, and lets a proposal wait",
    async (status) => {
      expect(await after({ status }, 0)).toMatchObject({ stopped: status });
      expect((await after({ status }, 0, false)).stopped).toBeUndefined();
    },
  );

  test("that ran out keeps a proposal from acting until it is renewed", async () => {
    const past = { leaseId: "l", endsAtMs: clock.now() - 1 } as Grant;
    const ends: string[] = [];
    const { promise: renewed, resolve } = Promise.withResolvers<void>();
    const renew = (): Promise<Renewal> => {
      queueMicrotask(resolve);
      const endsAtMs = clock.now() + 90_000;
      return Promise.resolve({ leaseId: "l", status: "renewed", endsAtMs });
    };
    await using lease = keepLease({ renew }, clock, past, (reason) =>
      ends.push(reason),
    );
    lease.workerEnded();
    expect(lease.obstacle()).toBe("hub");
    lease.renewNow();
    await renewed;
    await Bun.sleep(5);
    expect(lease.obstacle()).toBeUndefined();
    expect(ends).toEqual([]);
  });

  test("of a host the hub revoked ends the work at once", async () => {
    const revoked = () =>
      Promise.reject(new HubRefusal("credential-revoked", "Revoked"));
    expect(await stopOf(revoked, true)).toBe("lease-lost");
  });
});

describe("an issue", () => {
  const issue = {
    number: 12,
    state: "open",
    title: "Add it",
    body: "x".repeat(40_000),
    repository_url: "https://api.forge.example/repos/Acme/App",
    labels: [{ name: "b" }, "a"],
  };
  const read = (edit: object, itemId = "12") => {
    const file = join(scratch, "issue.json");
    writeFileSync(file, JSON.stringify({ ...issue, ...edit }));
    const gh = script("gh", `exec cat '${file}'`);
    const signal = new AbortController().signal;
    return readOpenIssue(gh, "acme/app", itemId, { signal, timeoutMs: 5_000 });
  };

  test("is read with its labels in order and its end marked where it is cut", async () => {
    const found = await read({});
    expect(found).toMatchObject({ labels: ["a", "b"], title: "Add it" });
    expect(found.body).toHaveLength(32_768);
    expect(found.body).toEndWith("cut off here.]");
  });

  test.each<[string, string, object]>([
    ["that was closed", "closed", { state: "closed" }],
    ["that is a pull request", "with an issue", { pull_request: {} }],
    [
      "that moved",
      "another repository",
      { repository_url: "https://api.forge.example/repos/acme/b" },
    ],
  ])("%s starts no work", async (_name, reason, edit) => {
    await expect(read(edit)).rejects.toThrow(reason);
  });

  test.each([[null], [7], [{ name: null }]])(
    "with a label %j is no answer, and is asked for again",
    async (label) => {
      const asked = read({ labels: ["a", label] });
      await expect(asked).rejects.toBeInstanceOf(ToolFailed);
    },
  );

  test("is asked for only by its number", async () => {
    await expect(read({}, "../../user")).rejects.toThrow("by its number");
  });
});

describe("the host's slots", () => {
  const [first, second] = runnersWith(1, 2);
  const always = () => true;
  const ignore = () => undefined;

  test("are taken in the configured order and never more than there are", () => {
    const seats = openSeats(
      { runners: [first, second], limit: 3 },
      always,
      ignore,
    );
    const taken = [seats.take(), seats.take(), seats.take()];
    expect(taken.map((seat) => seat?.runner().name)).toEqual(["a", "b", "b"]);
    expect(seats.open()).toBe("");
    expect(seats.take()).toBeUndefined();
    taken[0]?.leave();
    expect(seats.take()?.runner().name).toBe("a");
  });

  test("are free once the agent ended, up to the limit of held attempts", () => {
    let freed = 0;
    const seats = openSeats({ runners: [first], limit: 2 }, always, () => {
      freed += 1;
    });
    const waits = seats.take();
    expect(seats.open()).toBe("");
    waits?.agentEnded();
    waits?.agentEnded();
    expect(freed).toBe(1);
    seats.take()?.agentEnded();
    expect(seats.open()).toBe("");
    waits?.leave();
    waits?.leave();
    expect(seats.open()).toBe("a");
    seats.take();
    expect(seats.open()).toBe("");
  });

  test("leave the limit to others once the Hub has the result of an ended agent", () => {
    const seats = openSeats({ runners: [first], limit: 1 }, always, ignore);
    const one = seats.take();
    // Nothing but the end of the agent makes room for another one.
    one?.proposed();
    expect(seats.take()).toBeUndefined();
    one?.agentEnded();
    expect(seats.take()).toBeUndefined();
    one?.proposed();
    one?.proposed();
    const two = seats.take();
    expect(two?.runner().name).toBe("a");
    // The Hub still hears of both attempts.
    expect(seats.counts()).toMatchObject({
      availableSlots: 0,
      activeAttempts: 2,
    });
    one?.leave();
    one?.leave();
    expect(seats.take()).toBeUndefined();
    two?.leave();
    expect(seats.counts()).toMatchObject({
      availableSlots: 1,
      activeAttempts: 0,
    });
  });

  test("pass over a runner that cannot work, and keep to the one an issue names", () => {
    const passed = new Set<Runner>();
    const seats = openSeats(
      { runners: [first, second], limit: 9 },
      (runner) => !passed.has(runner),
      ignore,
    );
    const seat = seats.take();
    const named = seats.take("b");
    expect(named?.runner().name).toBe("b");
    passed.add(first);
    expect(seat?.move()).toBe(true);
    expect(seat?.runner().name).toBe("b");
    expect(seats.take("a")).toBeUndefined();
    passed.add(second);
    expect(seat?.move()).toBe(false);
    expect(seats.counts()).toEqual({
      totalSlots: 3,
      availableSlots: 0,
      activeAttempts: 2,
    });
  });

  test("count an agent that still runs on a runner that cannot work now", () => {
    const passed = new Set<Runner>();
    const seats = openSeats(
      { runners: [first, second], limit: 3 },
      (runner) => !passed.has(runner),
      ignore,
    );
    const seat = seats.take("a");
    passed.add(first);
    // The Hub takes the running one off again, which leaves the two of "b".
    expect(seats.capacity()).toEqual({
      usableSlots: 3,
      stageSlots: { pickup: 3, repair: 2, followup: 2, review: 2 },
      limitedBy: "accounts",
    });
    seat?.agentEnded();
    expect(seats.capacity()).toEqual({
      usableSlots: 2,
      stageSlots: { pickup: 2, repair: 2, followup: 2, review: 2 },
      limitedBy: "accounts",
    });
  });
});

describe("a runner that cannot work", () => {
  const harness = (said: string) => ({
    program: script(`limits-${crypto.randomUUID()}`, said),
    manifestDigest: "",
    packageDigest: "",
  });
  const limits = (state: string, resetsAtMs: number | null) =>
    `echo '${JSON.stringify({ schema: "jig-runner-limits/v1", state, resetsAtMs, reason: "Said so" })}'`;
  const { signal } = new AbortController();
  let nowMs = 1_000_000;
  const clock = { now: () => nowMs, sleep: () => Promise.resolve() };
  const codexHome = join(scratch, "codex");
  mkdirSync(codexHome, { recursive: true });
  const auth = join(codexHome, "auth.json");
  const codex: Runner = {
    ...RUNNER,
    name: "codex",
    kind: "codex",
    model: "gpt-6.2-sol",
    signIn: codexHome,
  };

  function open(said: string, runner = codex, forEvery = {}) {
    const told: (readonly Skip[])[] = [];
    const runners = openRunners({
      config: { harness: harness(said), runners: [runner] },
      unitSignIn: { [CLAUDE_SIGN_IN]: "of-the-unit" },
      forEvery,
      clock,
      elapsed: () => nowMs,
      log: () => undefined,
      changed: (skipped) => told.push(skipped),
    });
    return { runners, told };
  }

  test("is passed over until its limit ends", async () => {
    writeFileSync(auth, "{}");
    const untilMs = nowMs + 600_000;
    const { runners, told } = open(limits("rate-limited", untilMs));
    expect(await runners.ready(codex, signal)).toBeUndefined();
    // The harness renews the sign-in by itself, which ends no limit.
    utimesSync(auth, 1, 1);
    expect(runners.isUsable(codex)).toBe(false);
    nowMs = untilMs;
    expect(runners.needsSkipCheck()).toBe(true);
    runners.lookAgain();
    expect(runners.needsSkipCheck()).toBe(false);
    expect(runners.isUsable(codex)).toBe(true);
    expect(told).toEqual([[{ runner: "codex", why: "limit", untilMs }], []]);
  });

  test.each([
    ["1e999", 31 * 86_400_000],
    ["-1e999", 60_000],
    ["0.5", 60_000],
  ])("is passed over for a sane time when it names %s", async (named, ms) => {
    const said = limits("rate-limited", 7).replace(":7,", `:${named},`);
    const { runners, told } = open(said);
    expect(await runners.ready(codex, signal)).toBeUndefined();
    expect(told).toEqual([
      [{ runner: "codex", why: "limit", untilMs: nowMs + ms }],
    ]);
  });

  test("reads a separate Claude login once per account and never gives it to a worker", async () => {
    const quotaSource = join(scratch, "quota-profile");
    mkdirSync(quotaSource, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(quotaSource, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: { accessToken: "fixture-quota-value" },
      }),
      { mode: 0o600 },
    );
    const first: Runner = {
      ...RUNNER,
      kind: "claude",
      quotaSource,
      reserve: { weekly: 40 },
    };
    const second = { ...first, name: "same-account", reserve: { weekly: 20 } };
    const calls = join(scratch, "quota-calls");
    const reset = nowMs + 90_000;
    const say = JSON.stringify({
      schema: "jig-runner-limits/v1",
      state: "ok",
      resetsAtMs: null,
      reason: "reading",
      windows: [{ name: "weekly", usedPercent: 61, resetsAtMs: reset }],
    });
    const seen = openRunners({
      config: {
        harness:
          harness(`[ "$CLAUDE_CODE_OAUTH_TOKEN" = fixture-quota-value ] || exit 1
        echo called >> '${calls}'
        echo '${say}'`),
        runners: [first, second],
      },
      unitSignIn: { [CLAUDE_SIGN_IN]: "fixture-worker-value" },
      clock,
      log: () => undefined,
      changed: () => undefined,
    });
    const [reserved, available] = await Promise.all([
      seen.ready(first, signal),
      seen.ready(second, signal),
    ]);
    expect(reserved).toBeUndefined();
    expect(available?.[CLAUDE_SIGN_IN]).toBe("fixture-worker-value");
    expect(readFileSync(calls, "utf8")).toBe("called\n");
    nowMs = reset;
    expect(await seen.ready(first, signal)).toMatchObject({
      [CLAUDE_SIGN_IN]: "fixture-worker-value",
    });
  });

  test("never renews the quota sign-in, and says when it has ended", async () => {
    const quotaSource = join(scratch, "quota-ends");
    const file = join(quotaSource, ".credentials.json");
    mkdirSync(quotaSource, { recursive: true, mode: 0o700 });
    writeFileSync(
      file,
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "fixture-quota-value",
          refreshToken: "fixture-renewal-value",
          expiresAt: nowMs + 60_000,
        },
      }),
      { mode: 0o600 },
    );
    const before = [readFileSync(file, "utf8"), statSync(file).mtimeMs];
    const runner: Runner = {
      ...RUNNER,
      kind: "claude",
      quotaSource,
      reserve: { weekly: 40 },
    };
    const asked = join(scratch, "quota-asked");
    const said: string[] = [];
    const seen = openRunners({
      config: {
        harness: harness(`env >> '${asked}'; exit 1`),
        runners: [runner],
      },
      unitSignIn: { [CLAUDE_SIGN_IN]: "fixture-worker-value" },
      clock,
      log: (event) => said.push(event),
      changed: () => undefined,
    });
    expect(seen.isUnread(runner)).toBe(false);
    expect(await seen.ready(runner, signal)).toBeDefined();
    const env = readFileSync(asked, "utf8");
    expect(env).toContain("fixture-quota-value");
    expect(env).not.toContain("fixture-renewal-value");
    nowMs += 120_000;
    expect(seen.isUnread(runner)).toBe(true);
    // It still works, and asks nothing with a sign-in that has ended.
    expect(await seen.ready(runner, signal)).toMatchObject({
      [CLAUDE_SIGN_IN]: "fixture-worker-value",
    });
    expect(await seen.ready(runner, signal)).toBeDefined();
    expect(readFileSync(asked, "utf8")).toBe(env);
    expect(said).toEqual(["runner-limits-unavailable", "quota-unread"]);
    expect([readFileSync(file, "utf8"), statSync(file).mtimeMs]).toEqual(
      before,
    );
  });

  test("an unreadable gateway keeps the limit learned from a refused run across restart", () => {
    const gateway: Runner = {
      ...RUNNER,
      kind: "claude",
      signIn: join(scratch, "gateway-sign-in"),
      baseUrl: "https://gateway.invalid",
      account: { name: "Team Gateway", provider: "openscale", shared: true },
    };
    const open = () =>
      openRunners({
        config: {
          state: scratch,
          instance: "learned-budget",
          harness: harness("exit 2"),
          runners: [gateway],
        },
        unitSignIn: {},
        clock,
        log: () => undefined,
        changed: () => undefined,
      });
    const untilMs = nowMs + 600_000;
    open().learn(gateway, {
      kind: "refused",
      code: "rate-limited",
      reason: "Private provider detail",
      retryAtMs: untilMs,
    });
    const restarted = open();
    restarted.lookAgain();
    expect(restarted.accountBudgets()).toEqual([
      {
        name: "Team Gateway",
        models: [gateway.model],
        provider: "openscale",
        shared: true,
        windows: [],
        readAtMs: null,
        limitUntilMs: untilMs,
        noReading: "no-limit-published",
      },
    ]);
  });

  test("an idle account's budget is read once in four minutes, also when reading fails", async () => {
    const reads = join(scratch, "budget-reads");
    writeFileSync(reads, "");
    const account = (name: string): Runner => ({
      ...RUNNER,
      name,
      kind: "codex",
      signIn: join(scratch, name),
      account: { name, provider: "openai", shared: false },
    });
    const seen = openRunners({
      config: {
        state: scratch,
        instance: "idle-budget",
        harness: harness(
          `echo read >> ${reads}; case "$CODEX_HOME" in *broken) exit 1;; esac; ${limits("ok", null)}`,
        ),
        runners: [account("working"), account("broken")],
      },
      unitSignIn: {},
      clock,
      log: () => undefined,
      changed: () => undefined,
    });
    const count = () => readFileSync(reads, "utf8").trim().split("\n").length;
    const started = nowMs;
    try {
      expect(await seen.refreshBudgets(signal)).toBe(true);
      expect(count()).toBe(2);
      nowMs = started + 239_000;
      expect(await seen.refreshBudgets(signal)).toBe(false);
      expect(count()).toBe(2);
      nowMs = started + 240_000;
      expect(await seen.refreshBudgets(signal)).toBe(true);
      expect(count()).toBe(4);
    } finally {
      nowMs = started;
    }
  });

  test("an outside wall remains when a longer sign-in skip is mended", async () => {
    const state = { state: scratch, instance: "outside-shorter" };
    const seen = openRunners({
      config: { ...state, harness: harness("exit 2"), runners: [codex] },
      unitSignIn: {},
      clock,
      log: () => undefined,
      changed: () => undefined,
    });
    writeFileSync(auth, "{}");
    seen.learn(codex, {
      kind: "refused",
      code: "credential-revoked",
      reason: "Sign in again",
    });
    reportLimit(state, codex, nowMs, nowMs + 120_000);
    expect(seen.canLaunch(codex)).toBe(false);
    utimesSync(auth, 1, 1);
    expect(seen.canLaunch(codex)).toBe(false);
  });

  test("an outside report stops every runner of the account, however it is named", () => {
    const base: Runner = {
      ...RUNNER,
      kind: "claude",
      signIn: "/srv/agent.env",
    };
    const quota = { quotaSource: "/srv/quota" };
    const runners: Runner[] = [
      { ...base, name: "both", ...quota },
      { ...base, name: "agent" },
      { ...base, name: "reader", signIn: "/srv/other.env", ...quota },
      { ...base, name: "stranger", signIn: "/srv/stranger.env" },
    ];
    for (const [reported, walled] of [
      ["both", ["both", "agent", "reader"]],
      ["agent", ["both", "agent"]],
    ] as const) {
      const state = { state: scratch, instance: `outside-by-${reported}` };
      const seen = openRunners({
        config: { ...state, harness: harness("exit 2"), runners },
        unitSignIn: {},
        clock,
        log: () => undefined,
        changed: () => undefined,
      });
      const from = runners.find(({ name }) => name === reported);
      if (!from) throw new Error("no such runner");
      reportLimit(state, from, nowMs);
      const stopped = runners.filter((runner) => !seen.canLaunch(runner));
      expect(stopped.map(({ name }) => name)).toEqual([...walled]);
    }
  });

  test("an outside report applies to both runners using the same unit sign-in", () => {
    const state = { state: scratch, instance: "outside-unit" };
    const first: Runner = { ...RUNNER, kind: "claude" };
    const second = { ...first, name: "same-unit" };
    const seen = openRunners({
      config: {
        ...state,
        harness: harness("exit 2"),
        runners: [first, second],
      },
      unitSignIn: {},
      clock,
      log: () => undefined,
      changed: () => undefined,
    });
    reportLimit(state, first, nowMs);
    expect(seen.canLaunch(second)).toBe(false);
  });

  test("with a failed sign-in is used again once that is renewed", async () => {
    writeFileSync(auth, "{}");
    const { runners, told } = open(limits("credential-revoked", null));
    expect(await runners.ready(codex, signal)).toBeUndefined();
    expect(told).toEqual([
      [{ runner: "codex", why: "sign-in", untilMs: nowMs + 3_600_000 }],
    ]);
    utimesSync(auth, 1, 1);
    expect(runners.isUsable(codex)).toBe(true);
  });

  test.each([
    ["an older harness", "exit 2"],
    ["no known state", limits("unknown", null)],
    ["something else", "echo hello"],
    ["an account that may work", limits("ok", null)],
  ])("is not assumed from %s", async (_name, said) => {
    expect(await open(said).runners.ready(codex, signal)).toEqual({
      CODEX_HOME: codexHome,
    });
  });

  test("is asked for before the claim with Claude Code too", async () => {
    const claude: Runner = { ...RUNNER, name: "claude", kind: "claude" };
    const untilMs = nowMs + 600_000;
    const { runners, told } = open(limits("rate-limited", untilMs), claude);
    expect(await runners.ready(claude, signal)).toBeUndefined();
    expect(told).toEqual([[{ runner: "claude", why: "limit", untilMs }]]);
  });

  test("is known by what ended its agent, and by nothing else", () => {
    const { runners } = open("exit 2");
    const refused = (code: string) =>
      runners.learn(codex, { kind: "refused", code, reason: "It ended" });
    refused("dependency-unavailable");
    runners.learn(codex, { kind: "ended" });
    expect(runners.isUsable(codex)).toBe(true);
    refused("budget-exhausted");
    expect(runners.isUsable(codex)).toBe(false);
  });

  test("reads Claude Code's sign-in from its own file, or the unit's", async () => {
    const { signIn: _, ...own } = { ...codex, ...RUNNER, kind: "claude" };
    const claude = own as Runner;
    const unit = open("exit 2", claude).runners;
    expect(await unit.ready(claude, signal)).toEqual({
      [CLAUDE_SIGN_IN]: "of-the-unit",
    });
    const file = join(scratch, "claude.env");
    const withFile = { ...claude, signIn: file };
    const { runners } = open("exit 2", withFile);
    expect(await runners.ready(withFile, signal)).toBeUndefined();
    writeFileSync(file, `${CLAUDE_SIGN_IN}=of-the-file\n`);
    expect(await runners.ready(withFile, signal)).toEqual({
      [CLAUDE_SIGN_IN]: "of-the-file",
    });
  });

  test("gives every harness what each must be given, whatever its kind", async () => {
    const paths = { JIG_MERGE_PRIVATE_PATHS: '["/merge/token"]' };
    const { signIn: _, ...own } = { ...codex, ...RUNNER, kind: "claude" };
    const claude = own as Runner;
    const file = join(scratch, "claude-own.env");
    writeFileSync(file, `${CLAUDE_SIGN_IN}=of-the-file\n`);
    const withFile = { ...claude, signIn: file };
    for (const runner of [codex, claude, withFile])
      expect(
        await open("exit 2", runner, paths).runners.ready(runner, signal),
      ).toMatchObject(paths);
  });
});

describe("a configuration", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const config = {
    instance: "hub",
    state: "/srv/jig",
    harness: {
      program: "/opt/jig",
      manifestDigest: digest,
      packageDigest: digest,
    },
    repositories: { "acme/app": "/srv/app" },
    execution: { model: "m", procedure: "do-item", minutes: 60 },
    git: "/usr/bin/git",
    gh: "/usr/bin/gh",
  };

  test("is read as it is written", () => {
    const { execution, ...others } = config;
    expect(parseHostConfig(config)).toMatchObject({
      ...others,
      attempts: "/srv/jig/attempts",
      pauseFile: "/srv/jig/hub.paused",
      runners: [{ name: "claude", kind: "claude", slots: 1, ...execution }],
      limit: 1,
    });
  });

  test("names Codex for a model of Codex, with the sign-in that the unit names", () => {
    const { execution, ...others } = config;
    const codex = { ...execution, model: "gpt-6.2-sol" };
    expect(parseHostConfig({ ...others, execution: codex })).toMatchObject({
      runners: [{ name: "codex", kind: "codex", slots: 1, ...codex }],
      limit: 1,
    });
    expect(
      parseHostConfig({ ...others, execution: codex }).runners[0],
    ).not.toHaveProperty("signIn");
  });

  test("with runners holds as many attempts as they have slots, or its limit", () => {
    const { execution, ...others } = config;
    const runner = { ...RUNNER, minutes: execution.minutes };
    const runners = [
      { ...runner, name: "first", slots: 2 },
      {
        ...runner,
        name: "second",
        slots: 1,
        effort: "max",
        kind: "codex",
        model: "gpt-6.2-sol",
        signIn: "/srv/jig/codex",
      },
    ];
    expect(parseHostConfig({ ...others, runners })).toMatchObject({
      runners,
      limit: 3,
    });
    expect(parseHostConfig({ ...others, runners, limit: 5 }).limit).toBe(5);
  });

  test.each<[string, object]>([
    ["no runner", { runners: [] }],
    ["no slot", { runners: [{ ...RUNNER, slots: 0 }] }],
    ["an unknown kind", { runners: [{ ...RUNNER, kind: "other" }] }],
    [
      "a model of another kind",
      { runners: [{ ...RUNNER, model: "gpt-6.2-sol" }] },
    ],
    ["the same name twice", { runners: [RUNNER, RUNNER] }],
    [
      "more slots than a host may report",
      {
        runners: [
          { ...RUNNER, slots: 200 },
          { ...RUNNER, name: "second", slots: 1 },
        ],
      },
    ],
    ["a limit and no runners", { runners: undefined, limit: 2 }],
    ["both forms", { execution: config.execution }],
  ])("with %s in its runners is refused", (_name, edit) => {
    const { execution: _, ...others } = config;
    const file = { ...others, runners: [RUNNER], ...edit };
    expect(() => parseHostConfig(file)).toThrow(EnrollmentFailure);
  });

  test("allows a repository further registries, on 443 unless it says", () => {
    const { registries } = parseHostConfig({
      ...config,
      registries: { "acme/app": ["npm.acme.example", "pkg.example:65535"] },
    });
    expect(registries).toEqual({
      "acme/app": ["npm.acme.example:443", "pkg.example:65535"],
    });
    expect(parseHostConfig(config).registries).toEqual({});
  });

  test.each<[string, object]>([
    ["registries for a repository it lacks", { registries: { "a/b": [] } }],
    ["one registry", { registries: { "acme/app": "npm.example" } }],
    [
      "a registry's address",
      { registries: { "acme/app": ["https://npm.example/"] } },
    ],
    ["no such port", { registries: { "acme/app": ["npm.example:65536"] } }],
    ["every registry", { registries: { "acme/app": ["*.example"] } }],
    ["a program looked up on PATH", { gh: "gh" }],
    ["an unknown field", { slots: 2 }],
    ["a repository in another form", { repositories: { app: "/srv/app" } }],
    ["no time limit", { execution: { model: "m", procedure: "p" } }],
  ])("with %s is refused", (_name, edit) => {
    expect(() => parseHostConfig({ ...config, ...edit })).toThrow(
      EnrollmentFailure,
    );
  });

  test("starts the loop only in the unit", () => {
    const file = join(scratch, "host.json");
    writeFileSync(file, JSON.stringify({ ...config, state: scratch }));
    const main = join(import.meta.dir, "../../packages/dispatcher/src/main.ts");
    const start = (...env: string[]) =>
      run("env", ...env, process.execPath, main, "run", "--config", file);
    const outside = start("-u", IN_UNIT);
    expectSpawnExit(outside, 1, "run outside the unit");
    const refusal = "Only the unit starts the loop";
    expect(outside.stderr).toContain(refusal);
    expect(start(`${IN_UNIT}=1`).stderr).not.toContain(refusal);
  });
});
