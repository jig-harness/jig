// Scope: `tools/hub-install/jira.ts` with the installed Hub's own sign-in: from
// a machine without Jira to one that reads it and back, the change of the
// account, what is refused and leaves the Hub as it was, two runs at once, no
// secret where it must not be, and what `doctor` says about each fault.
import { expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { turnOff } from "../hub-install/jira.ts";
import {
  type Machine,
  NEW_ACCOUNT,
  PROJECT_ID,
  TIMER,
  withJiraMachines,
} from "./jira-install-fixture.ts";
import { HUB_ACCOUNT, LIFE_MS, SITE } from "./jira-sign-in-fixture.ts";

interface HubSettings {
  readonly sources: { readonly jira: Record<string, unknown> };
}
type Ran = Awaited<ReturnType<Machine["run"]>>;

const expectDone = (ran: Ran) => expectSpawnExit(ran, 0);

function expectRefused(ran: Ran, words: string) {
  expect(ran.stderr).toContain(words);
  expectSpawnExit(ran, 2);
}

/** Changes one of the JSON files of a machine. */
function edit<T>(file: string, change: (value: T) => void) {
  const value: T = JSON.parse(readFileSync(file, "utf8"));
  change(value);
  writeFileSync(file, JSON.stringify(value));
}

/** Changes what systemd and the Hub of a machine keep. */
const editMachine = (one: Machine, changed: Record<string, unknown>) =>
  edit(join(one.root, "machine.json"), (value: object) => {
    Object.assign(value, changed);
  });

/** Nothing reads Jira, and nothing renews. */
function expectUntouched(one: Machine) {
  expect(readFileSync(one.hubConfig, "utf8")).toBe(one.before);
  expect(one.machine()).toEqual({
    active: [],
    running: one.before,
    bound: [],
  });
}

test("Jira is set up with every right, once, and taken away without a trace", async () => {
  await withJiraMachines(async (machine) => {
    const one = machine();
    const empty = one.installed();
    const file = one.settings();
    const first = await one.run(["on", file]);
    expectDone(first);
    expect(first.hasAsked).toBe(true);

    const files = one.files();
    const rights = Object.entries(files)
      .filter(([name]) => /^(?:sign-ins|etc\/jira|systemd\/)/.test(name))
      .map(([name, text]) => `${text.split(" ")[0]} ${name}`);
    const folder = `sign-ins/${SITE}-read`;
    expect(rights.toSorted()).toEqual(
      [
        "755 sign-ins",
        `711 ${folder}`,
        `600 ${folder}/client-secret`,
        `600 ${folder}/sign-in.json`,
        `600 ${folder}/sign-in.json.lock`,
        `600 ${folder}/status.json`,
        `600 ${folder}/token`,
        "644 etc/jira-read.json",
        "644 systemd/jig-renew-jira@read.service",
        `644 systemd/${TIMER}`,
      ].toSorted(),
    );
    const { active, running, bound } = one.machine();
    expect(active).toEqual([TIMER]);
    expect(bound).toEqual([PROJECT_ID]);
    expect(JSON.parse(running).sources.jira).toEqual({
      cloudId: SITE,
      site: "https://example.atlassian.net",
      callsPerHour: 600,
      projects: { [PROJECT_ID]: { key: "ABC", repositoryId: "1001" } },
      tokenFile: join(one.folder, "token"),
    });
    expect(one.jira.isLive(one.token() ?? "")).toBe(true);
    // Only the settings of the sign-in name the reader of the token.
    expect(
      JSON.parse(
        readFileSync(join(one.layout.etcDir, "jira-read.json"), "utf8"),
      ),
    ).toEqual({
      jira: {
        app: "read",
        cloudId: SITE,
        clientId: "read-client",
        callback: "https://hub.example.com/sources/jira/callback",
        projects: ["ABC"],
        reader: process.getuid?.(),
        hub: one.hubConfig,
      },
    });

    const well = await one.run(["doctor"]);
    expectDone(well);
    expect(well.stdout).toContain(`(${HUB_ACCOUNT}) at https://example`);

    // Again, also without the file of the settings: nobody is asked.
    for (const args of [["on", file], ["on"]]) {
      const again = await one.run(args);
      expectDone(again);
      expect(again.hasAsked).toBe(false);
      expect(one.files()).toEqual(files);
    }

    // Atlassian ended the consent: the same command asks again.
    one.jira.revoke();
    one.jira.offsetMs += LIFE_MS;
    const anew = await one.run(["on"]);
    expectDone(anew);
    expect(anew.hasAsked).toBe(true);
    expect(one.jira.isLive(one.token() ?? "")).toBe(true);

    const off = await one.run(["off"]);
    expectDone(off);
    expect(one.installed()).toEqual(empty);
    const twice = await one.run(["off"]);
    expectDone(twice);
    expect(one.installed()).toEqual(empty);
    const said = [first, well, anew, off, twice]
      .map(({ stdout, stderr }) => stdout + stderr)
      .join();
    expect(one.leaked(said)).toEqual([]);
    expect((await one.run(["doctor"])).stdout).not.toContain("jira");
  });
}, 60_000);

test("what the consent or the settings refuse leaves the Hub without Jira", async () => {
  await withJiraMachines(async (machine) => {
    const other = {
      id: "99999999-2222-4333-8444-555555555555",
      url: "https://other.atlassian.net",
      scopes: ["read:jira-work", "read:jira-user"],
    };
    const cases: readonly [
      string,
      (one: ReturnType<typeof machine>) => void,
    ][] = [
      ["another site", ({ jira }) => (jira.resources = [other])],
      [
        "too many scopes",
        ({ jira }) =>
          (jira.tokenAnswer = {
            scope:
              "read:jira-work read:jira-user write:jira-work offline_access",
          }),
      ],
      ["an administrator", ({ jira }) => (jira.isAdministrator = true)],
      ["a foreign project", ({ jira }) => (jira.projects = ["ABC", "XYZ"])],
    ];
    await Promise.all(
      cases.map(async ([, prepare]) => {
        const one = machine();
        prepare(one);
        const ran = await one.run(["on", one.settings()]);
        expectRefused(ran, "No account was taken");
        expect(ran.hasAsked).toBe(true);
        expect(one.hasSignIn()).toBe(false);
        expectUntouched(one);
        expect(one.leaked(ran.stdout + ran.stderr)).toEqual([]);
      }),
    );
    const declined = machine();
    expectRefused(
      await declined.run(["on", declined.settings()], { confirm: "no" }),
      "No account was taken",
    );
    expectUntouched(declined);

    // The address that the Hub would show is not the one that was consented to.
    const moved = machine();
    expectRefused(
      await moved.run([
        "on",
        moved.settings("read", { site: "https://other.atlassian.net" }),
      ]),
      "Correct site in the settings",
    );
    expectUntouched(moved);
    expectDone(await moved.run(["on", moved.settings()]));

    const wrong: readonly [Record<string, unknown>, string][] = [
      [{ tokenFile: "/tmp/token" }, "no tokenFile"],
      [{ clientSecretFile: undefined }, "must name a clientSecretFile"],
      [{ cloudId: "../../etc" }, "Invalid cloudId"],
      [{ site: "http://example.atlassian.net" }, "Invalid Jira site"],
      [{ projects: {} }, "projects"],
      [{ owner: "x" }, "unknown configuration field"],
    ];
    const one = machine();
    for (const [changed, words] of wrong) {
      expectRefused(
        await one.run(["on", one.settings("read", changed)]),
        words,
      );
      expect(existsSync(one.signIns)).toBe(false);
    }
    const file = one.settings();
    chmodSync(join(one.root, "read-secret"), 0o644);
    expectRefused(await one.run(["on", file]), "private regular file");
    expectRefused(await one.run(["on", "read.json"]), "full path");
    expectRefused(await one.run(["on"]), "name --jira-file");
    expectUntouched(one);
    expect(existsSync(one.signIns)).toBe(false);

    // Somebody else could exchange the folder.
    const open = machine();
    const settings = open.settings();
    chmodSync(open.root, 0o777);
    expectRefused(await open.run(["on", settings]), "writable by no other");
    expectUntouched(open);
    expect(existsSync(join(open.folder, "client-secret"))).toBe(false);

    // Other settings are not put over those that stand.
    const set = machine();
    expectDone(await set.run(["on", set.settings()]));
    const stands = set.installed();
    expectRefused(
      await set.run(["on", set.settings("next")]),
      "Use change-account",
    );
    expectRefused(
      await set.run(["on", set.settings("read", { callsPerHour: 700 })]),
      "or off first",
    );
    expect(set.installed()).toEqual(stands);
    // Nor over a change of the account that was cut short.
    const next = join(set.layout.etcDir, "jira-read.next.json");
    writeFileSync(next, "{}");
    expectRefused(await set.run(["on"]), "Run change-account again, or off");
    expectDone(await set.run(["off"]));
    expect(existsSync(next)).toBe(false);
  });
}, 60_000);

test("another account takes the sign-in over, and a refused one does not", async () => {
  await withJiraMachines(async (machine) => {
    const one = machine();
    expectDone(await one.run(["on", one.settings()]));
    const file = one.settings("next");
    const stands = one.installed();
    const change = ["change-account", file, HUB_ACCOUNT];
    const asNew = { as: NEW_ACCOUNT, client: "next" } as const;
    const said: string[] = [];
    const refused = async (
      args: readonly string[],
      options: Parameters<typeof one.run>[1],
      words: string,
    ) => {
      const ran = await one.run(args, options);
      expectRefused(ran, words);
      expect(ran.stderr).toContain("The Hub goes on as before");
      expect(one.installed()).toEqual(stands);
      said.push(ran.stdout + ran.stderr);
    };
    await refused(
      change,
      { ...asNew, as: HUB_ACCOUNT },
      `This is still the account ${HUB_ACCOUNT}`,
    );
    await refused(
      ["change-account", file, NEW_ACCOUNT],
      asNew,
      `This sign-in belongs to another account, ${HUB_ACCOUNT}`,
    );
    await refused(change, { ...asNew, confirm: "no" }, "was not confirmed");
    one.jira.isAdministrator = true;
    await refused(change, asNew, "administers");
    one.jira.isAdministrator = false;
    expectRefused(
      await one.run(
        [
          "change-account",
          one.settings("next", { callsPerHour: 700 }),
          HUB_ACCOUNT,
        ],
        asNew,
      ),
      "the clientId and its secret alone",
    );
    expect(one.installed()).toEqual(stands);
    // The old account's sign-in is renewed as before.
    one.jira.offsetMs += LIFE_MS / 2;
    const old = one.token();
    expectDone(await one.run(["on"]));
    expect(one.token()).not.toBe(old);

    const done = await one.run(
      ["change-account", one.settings("next"), HUB_ACCOUNT],
      asNew,
    );
    expectDone(done);
    expect(one.signIn()).toMatchObject({
      accountId: NEW_ACCOUNT,
      clientId: "next-client",
      earlierAccounts: [HUB_ACCOUNT],
    });
    expect(readFileSync(join(one.folder, "client-secret"), "utf8").trim()).toBe(
      one.jira.clients.next.secret,
    );
    expect(existsSync(join(one.folder, "new-client-secret"))).toBe(false);
    expect(readFileSync(one.hubConfig, "utf8")).toBe(
      stands["etc/hub.json"]?.slice(4) ?? "",
    );
    // The change that is done is not taken for one that was cut short.
    const changed = one.installed();
    const late = await one.run([
      "change-account",
      one.settings("read"),
      HUB_ACCOUNT,
    ]);
    expectRefused(late, "The Hub goes on as before");
    expect(one.installed()).toEqual(changed);
    // A renewal and a new consent keep the earlier account.
    one.jira.offsetMs += LIFE_MS / 2;
    expectDone(await one.run(["on"]));
    one.jira.revoke();
    one.jira.offsetMs += LIFE_MS;
    expectDone(await one.run(["on"], asNew));
    expect(one.signIn().earlierAccounts).toEqual([HUB_ACCOUNT]);
    // Nobody but the new account may consent now.
    one.jira.revoke();
    one.jira.offsetMs += LIFE_MS;
    expectRefused(
      await one.run(["on"], { client: "next" }),
      "No account was taken",
    );
    said.push(done.stdout + done.stderr);
    expect(one.leaked(said.join())).toEqual([]);
  });
}, 60_000);

test("a renewal keeps quiet while the account changes, and not when that was cut short", async () => {
  await withJiraMachines(async (machine) => {
    const one = machine();
    expectDone(await one.run(["on", one.settings()]));
    const here = join(one.layout.etcDir, "jira-read.json");
    const settings = readFileSync(here, "utf8");
    // Settings of another app without a change of the account are wrong at once.
    writeFileSync(here, settings.replace("read-client", "other-client"));
    expectSpawnExit(await one.run(["renew"]), 1);
    writeFileSync(here, settings);
    const change = ["change-account", one.settings("next"), HUB_ACCOUNT];
    const asNew = { as: NEW_ACCOUNT, client: "next" } as const;
    expectDone(await one.run(change, asNew));
    // The moment before the new settings are in place.
    const changed = readFileSync(here, "utf8");
    writeFileSync(here, settings);
    const files = one.installed();
    const quiet = await one.run(["renew"]);
    expectDone(quiet);
    expect(quiet.stderr.trim()).toBe("");
    expect(one.installed()).toEqual(files);

    // No other change is taken before this one is finished.
    for (const args of [
      ["change-account", one.settings("read"), HUB_ACCOUNT],
      ["change-account", one.settings("next"), NEW_ACCOUNT],
    ]) {
      const wrong = await one.run(args, asNew);
      expectRefused(wrong, `--from ${HUB_ACCOUNT}`);
      expect(wrong.stderr).not.toContain("goes on as before");
      expect(wrong.hasAsked).toBe(false);
      expect(one.installed()).toEqual(files);
    }

    one.jira.offsetMs += 2 * 60_000;
    const told = await one.run(["renew"]);
    expect(told.stderr).toContain("belongs to another site or app");
    expectSpawnExit(told, 1);
    const status = join(one.folder, "status.json");
    expect(JSON.parse(readFileSync(status, "utf8")).state).toBe("refused");

    expectDone(await one.run(change, asNew));
    expect(readFileSync(here, "utf8")).toBe(changed);
    expectDone(await one.run(["renew"]));
    expect(JSON.parse(readFileSync(status, "utf8")).state).toBe("signed-in");
  });
}, 60_000);

test("nothing counts as done while the renewal gets no turn", async () => {
  await withJiraMachines(async (machine) => {
    const one = machine();
    expectDone(await one.run(["on", one.settings()]));
    editMachine(one, { isHeld: true });
    expectRefused(await one.run(["on"]), "cannot be renewed now");
    const change = ["change-account", one.settings("next"), HUB_ACCOUNT];
    const asNew = { as: NEW_ACCOUNT, client: "next" } as const;
    expectRefused(await one.run(change, asNew), "cannot be renewed now");
    editMachine(one, { isHeld: false });
    const again = await one.run(change, asNew);
    expectDone(again);
    expect(again.hasAsked).toBe(false);
    expect(one.jira.isLive(one.token() ?? "")).toBe(true);
  });
}, 60_000);

test("taking Jira away names what is left, and what is another's", async () => {
  await withJiraMachines(async (machine) => {
    const set = async () => {
      const one = machine();
      expectDone(await one.run(["on", one.settings()]));
      return one;
    };
    // The Hub is down: the secrets go, and the rest when it is back.
    const down = await set();
    editMachine(down, { isDown: true });
    const half = await down.run(["off"]);
    expectRefused(
      half,
      "hub-unreachable. Settle what this names, start the Hub if it is down, then run off again",
    );
    expect(existsSync(down.signIns)).toBe(false);
    expect(down.machine().active).toEqual([]);
    editMachine(down, { isDown: false });
    expectDone(await down.run(["off"]));
    expect(readFileSync(down.hubConfig, "utf8")).toBe(down.before);
    expect(down.machine().bound).toEqual([]);

    // No settings name this folder any more.
    const lost = await set();
    rmSync(join(lost.layout.etcDir, "jira-read.json"));
    expectRefused(await lost.run(["off"]), `${SITE}-read is still here`);
    expect(lost.hasSignIn()).toBe(true);

    // A timer that somebody made by hand after the README of the Hub.
    const byHand = await set();
    const units = byHand.layout.systemdDir;
    for (const name of [TIMER, TIMER.replace(".timer", ".service")])
      rmSync(join(units, name));
    writeFileSync(join(units, "jig-renew-jira@.timer"), "[Timer]\n");
    expectRefused(await byHand.run(["off"]), `disable --now ${TIMER}`);
    expect(existsSync(byHand.signIns)).toBe(false);
    expect(byHand.machine().active).toEqual([TIMER]);
    editMachine(byHand, { active: [] });
    expectDone(await byHand.run(["off"]));

    const foreign = await set();
    writeFileSync(join(foreign.layout.systemdDir, TIMER), "[Timer]\n");
    expectRefused(await foreign.run(["off"]), "another installation");
    expect(existsSync(join(foreign.layout.systemdDir, TIMER))).toBe(true);

    const linked = await set();
    const elsewhere = join(linked.root, "elsewhere");
    renameSync(linked.folder, elsewhere);
    symlinkSync(elsewhere, linked.folder);
    expectRefused(await linked.run(["off"]), "no link");
    expect(existsSync(join(elsewhere, "sign-in.json"))).toBe(true);

    // An older Hub does not start with the breakers of Jira.
    const tuned = await set();
    const other = { key: "github-reads" };
    edit(tuned.hubConfig, ({ sources }: { sources: object }) => {
      const breakers = [{ key: "jira-reads" }, other, { key: "jira-sign-in" }];
      Object.assign(sources, { breakers });
    });
    expectDone(await tuned.run(["off"]));
    expect(
      JSON.parse(readFileSync(tuned.hubConfig, "utf8")).sources.breakers,
    ).toEqual([other]);
  });
}, 60_000);

test("taking Jira away ends a binding that the Hub does not serve, or names it", async () => {
  await withJiraMachines(async (machine) => {
    // The Hub keeps the binding in each of these, and serves the project again
    // once a person has confirmed it.
    for (const state of ["restore-unconfirmed", "another-hub", "not-bound"]) {
      const one = machine();
      expectDone(await one.run(["on", one.settings()]));
      editMachine(one, { state });
      expectDone(await one.run(["off"]));
      expect({ state, bound: one.machine().bound }).toEqual({
        state,
        bound: [],
      });
      expect(readFileSync(one.hubConfig, "utf8")).toBe(one.before);
    }

    const kept = machine();
    expectDone(await kept.run(["on", kept.settings()]));
    editMachine(kept, { state: "giving-back", keeps: "work-open: an offer" });
    const settings = readFileSync(kept.hubConfig, "utf8");
    const left = await kept.run(["off"]);
    expectRefused(
      left,
      `the binding of the Jira project ${PROJECT_ID} may still be there`,
    );
    expect(left.stderr).toContain("work-open: an offer");
    expect(readFileSync(kept.hubConfig, "utf8")).toBe(settings);
    editMachine(kept, { keeps: undefined });
    expectDone(await kept.run(["off"]));
    expect(kept.machine().bound).toEqual([]);
    expect(readFileSync(kept.hubConfig, "utf8")).toBe(kept.before);
  });
}, 60_000);

test("a machine, a Hub or a sign-in that is not as it must be is refused", async () => {
  await withJiraMachines(async (machine) => {
    // Whoever could write the marker would choose what root runs.
    const marked = machine();
    const { layout } = marked;
    const text = readFileSync(layout.marker, "utf8");
    const file = marked.settings();
    chmodSync(layout.marker, 0o666);
    expectRefused(await marked.run(["on", file]), "names no installed hub");
    chmodSync(layout.marker, 0o644);
    const other = join(marked.root, "other");
    renameSync(text.split("\n")[1] ?? "", other);
    writeFileSync(layout.marker, `jig-hub-install\n${other}\n`);
    expectRefused(await marked.run(["on", file]), "names no installed hub");
    expectUntouched(marked);
    renameSync(other, text.split("\n")[1] ?? "");
    writeFileSync(layout.marker, text);
    const runner = () => ({ exitCode: 1, stdout: "", stderr: "it went on" });
    const uid = spyOn(process, "getuid").mockReturnValue(-1);
    try {
      const run = turnOff({ layout, runner });
      await expect(run).rejects.toThrow("names no installed hub");
    } finally {
      uid.mockRestore();
    }

    const unserved = machine();
    editMachine(unserved, { state: "authority-unverified" });
    expectRefused(
      await unserved.run(["on", unserved.settings()]),
      `does not serve the Jira project ${PROJECT_ID}: authority-unverified`,
    );

    // An outage at Atlassian asks nobody for a new consent.
    const one = machine();
    expectDone(await one.run(["on", one.settings()]));
    one.jira.offsetMs += LIFE_MS / 2;
    one.jira.refuses = new Response("", { status: 503 });
    const waits = await one.run(["on"]);
    expectRefused(waits, "cannot be renewed now");
    expect(waits.hasAsked).toBe(false);

    // The folder is looked at before the new secret is written.
    const change = ["change-account", one.settings("next"), HUB_ACCOUNT];
    chmodSync(one.folder, 0o777);
    const open = await one.run(change);
    expectRefused(open, "writable by no other");
    expect(open.stderr).not.toContain("was not changed");
    chmodSync(one.folder, 0o711);
    edit(join(one.folder, "sign-in.json"), (value: object) => {
      Object.assign(value, { earlierAccounts: [1] });
    });
    expectRefused(await one.run(change), "The sign-in file is damaged");
  });
}, 60_000);

test("of two runs at once one is refused, and the other one finishes", async () => {
  await withJiraMachines(async (machine) => {
    const one = machine();
    const file = one.settings();
    const asked = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    one.jira.arrived = async () => {
      asked.resolve();
      await held.promise;
    };
    const first = one.run(["on", file]);
    await asked.promise;
    for (const args of [["on", file], ["off"], ["change-account", file, "x"]])
      expectRefused(await one.run(args), "Another hub installer is running");
    held.resolve();
    expectDone(await first);
    expect(one.machine().bound).toEqual([PROJECT_ID]);
  });
}, 60_000);

test("doctor names each fault and what to do, and never a secret", async () => {
  await withJiraMachines(async (machine) => {
    const says = async (
      fault: (one: ReturnType<typeof machine>) => unknown,
      ...words: readonly string[]
    ) => {
      const one = machine();
      expectDone(await one.run(["on", one.settings()]));
      await fault(one);
      const ran = await one.run(["doctor"]);
      const { stdout, stderr } = ran;
      for (const word of words) expect(stdout + stderr).toContain(word);
      expectSpawnExit(ran, 1);
      expect(one.leaked(stdout + stderr)).toEqual([]);
    };
    await Promise.all([
      says(
        (one) => writeFileSync(one.hubConfig, one.before),
        "fail jira: The Hub does not read Jira yet",
        "on with --jira-file",
      ),
      says(
        (one) =>
          edit(one.hubConfig, ({ sources }: HubSettings) => {
            sources.jira.projects = {};
            sources.jira.tokenFile = "/run/other";
          }),
        "do not agree: tokenFile, projects.",
      ),
      says(
        (one) =>
          edit(
            join(one.layout.etcDir, "jira-read.json"),
            ({ jira }: { jira: { reader: number; callback: string } }) => {
              jira.reader += 1;
              jira.callback = jira.callback.replace("hub.", "old.");
            },
          ),
        "do not agree: reader, callback.",
      ),
      says(
        (one) => rmSync(join(one.layout.etcDir, "jira-read.json")),
        "jira-read.json is missing",
      ),
      says(
        (one) => chmodSync(join(one.folder, "client-secret"), 0o644),
        "its file client-secret is not private",
      ),
      ...["sign-in.json", "token"].map((name) =>
        says(
          (one) => chmodSync(join(one.folder, name), 0o640),
          "fail jira: Not a file that its own account alone can read",
          `-read/${name}. Somebody may have read it`,
        ),
      ),
      says((one) => {
        const moved = join(one.signIns, "token");
        renameSync(join(one.folder, "token"), moved);
        symlinkSync(moved, join(one.folder, "token"));
      }, "-read/token. Somebody may have read it"),
      says(
        // The token belongs to the reader that the settings name.
        (one) =>
          edit(
            join(one.layout.etcDir, "jira-read.json"),
            ({ jira }: { jira: { reader: number } }) => {
              jira.reader += 1;
            },
          ),
        "-read/token. Somebody may have read it",
      ),
      says(
        (one) => chmodSync(one.folder, 0o777),
        "writable by no other account",
      ),
      says(
        (one) => editMachine(one, { active: [] }),
        "The renewal does not run",
      ),
      says(
        async (one) => {
          one.jira.isAdministrator = true;
          one.jira.offsetMs += LIFE_MS / 2;
          expectSpawnExit(await one.run(["on"], { confirm: "no" }), 2);
        },
        `(${HUB_ACCOUNT}) at https://example.atlassian.net is refused since`,
        "administers",
      ),
      says(
        async (one) => {
          one.jira.revoke();
          one.jira.offsetMs += LIFE_MS / 2;
          expectSpawnExit(await one.run(["on"], { confirm: "no" }), 2);
        },
        `(${HUB_ACCOUNT}) at https://example.atlassian.net has ended since`,
        "jira.ts on and sign in as that account again",
      ),
      says(
        (one) =>
          writeFileSync(join(one.folder, "new-client-secret"), "x".repeat(20)),
        "A change of the account or of the app's secret was cut short",
      ),
    ]);
  });
}, 60_000);
