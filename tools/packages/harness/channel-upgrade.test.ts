// Scope: `jig upgrade` from a channel, by the real command line: which release
// it takes, what it refuses and by which reason, and that a refusal leaves the
// installed set as it was. The channel is served on this machine, and every
// key is the test's own (trust-fixture.ts).
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { buildName } from "./release.ts";
import type { Ran } from "./switch-fixture.ts";
import {
  keyChange,
  type Keys,
  makeKeys,
  type TrustMachine,
  trustMachine,
  withdrawal,
} from "./trust-fixture.ts";

/** Each test starts `jig` several times and they run side by side, which a small machine does slowly. */
setDefaultTimeout(120_000);

const DAY_MS = 24 * 60 * 60_000;

describe.skipIf(
  skipsOnWindows("file-system", "the installed files carry POSIX modes"),
)("jig upgrade from a channel", () => {
  /** A machine on release 2 of `stable`, which shows release 2. Each test has one of its own, so they run side by side. */
  async function onTwo() {
    const m = trustMachine();
    const two = m.publish("two", 2);
    m.show("stable", { release: two });
    expectSpawnExit(await m.follow(two), 0, "the first install");
    return { ...m, two };
  }
  const upgrade = (m: TrustMachine, ...args: string[]) =>
    m.jig(["upgrade", "--no-tool-update", ...args]);

  /** `jig upgrade` is refused for `reason`, and everything installed is as before. */
  async function expectRefused(
    m: TrustMachine,
    reason: string | RegExp,
    ...args: string[]
  ): Promise<Ran> {
    const before = m.installed();
    const ran = await upgrade(m, ...args);
    expectSpawnExitNot(ran, 0);
    expect(ran.stderr).toMatch(
      typeof reason === "string" ? new RegExp(reason) : reason,
    );
    expect(m.installed()).toEqual(before);
    expect(m.downloads()).toEqual([]);
    expectSpawnExit(await m.jig(["verify"]), 0, "the set that stays");
    return ran;
  }

  async function expectUpgraded(
    m: TrustMachine,
    sequence: number,
    ...args: string[]
  ) {
    const ran = await upgrade(m, ...args);
    expectSpawnExit(ran, 0, `to release ${sequence}`);
    expect(m.record().sequence).toBe(sequence);
    expect(m.downloads()).toEqual([]);
    expectSpawnExit(await m.jig(["verify"]), 0);
    return ran;
  }

  /** Two new keys, and the key change to them. */
  function changeFrom(
    number: number,
    main: Keys,
    spare: Keys,
    ...rest: [Parameters<typeof keyChange>[4]?, object?]
  ) {
    const next = { main: makeKeys(), spare: makeKeys() };
    return { ...next, line: keyChange(number, main, next, spare, ...rest) };
  }

  describe("which release", () => {
    test.concurrent("without a number it is the newest on the machine's channel, and with one it is that release", async () => {
      using m = await onTwo();
      m.publish("three", 3);
      const four = m.publish("four", 4);
      const five = m.publish("five", 5);
      m.show("stable", { release: four });
      m.show("latest", { release: five });
      await expectUpgraded(m, 3, "3");
      await expectUpgraded(m, 4);
      expect(m.seen().channel).toBe("stable");
      await expectUpgraded(m, 5, "--channel", "latest");
      expect(m.seen().channel).toBe("latest");
    });

    test.concurrent("only what changed is downloaded: the same program is copied", async () => {
      using m = await onTwo();
      const program = readFileSync(m.record().harness.path, "utf8");
      m.show("stable", { release: m.publish("three", 3, { program }) });
      m.asked.length = 0;
      await expectUpgraded(m, 3);
      expect(m.asked.some((path) => path.endsWith(buildName()))).toBe(false);
      expect(m.asked.some((path) => path.endsWith("jig-plugin.tar"))).toBe(
        true,
      );
    });

    test.concurrent("nothing is downloaded when the newest is installed", async () => {
      using m = await onTwo();
      const before = m.installed();
      m.asked.length = 0;
      const ran = await upgrade(m, "--json");
      expectSpawnExit(ran, 0);
      expect(m.asked.filter((path) => path.includes("/vtwo/"))).toEqual([]);
      expect(JSON.parse(ran.stdout)).toMatchObject({
        outcome: "unchanged",
        harness: { after: { sequence: 2 } },
      });
      expect(m.installed()).toEqual(before);
    });

    test.concurrent("an upgrade to the release in force takes its options and repairs what is beside it", async () => {
      using m = await onTwo();
      // The agent tool updated itself.
      const pinned = m.record().tools[0]?.programDigest;
      appendFileSync(m.agent, "# newer\n");
      expectSpawnExit(await upgrade(m, "--bun", process.execPath), 0);
      const command = join(m.home, ".local/bin/jig");
      expect(existsSync(command)).toBe(true);
      expect(m.record().sequence).toBe(2);
      expect(m.record().tools[0]?.programDigest).not.toBe(pinned);
      rmSync(command);
      // Also by its number, and each tool is asked to update its copy.
      const ran = await m.jig([
        ...["upgrade", "2", "--json"],
        ...["--bun", process.execPath],
      ]);
      expect(JSON.parse(ran.stdout)).toMatchObject({
        outcome: "unchanged",
        toolUpdates: [{}],
      });
      expect(existsSync(command)).toBe(true);
    });

    test.concurrent("a release with work that the installed jig does not know", async () => {
      using m = await onTwo();
      const three = m.publish("three", 3, {
        list: (list) => ({
          ...list,
          operations: [...list.operations, "skill.of-tomorrow"].sort(),
        }),
      });
      m.show("stable", { release: three });
      const ran = await upgrade(m);
      // This jig stands in for release 3 too, so the set holds itself to its
      // list after the switch and the one before returns.
      expectSpawnExitNot(ran, 0);
      expect(ran.stderr).toMatch(
        /failed its check after the switch, so release 2 is in force again.*promises skill\.of-tomorrow/,
      );
    });

    test.concurrent("a release that a way back left comes again only by its number", async () => {
      using m = await onTwo();
      m.show("stable", { release: m.publish("three", 3) });
      await expectUpgraded(m, 3);
      expectSpawnExit(await m.jig(["rollback"]), 0);
      const ran = await upgrade(m);
      expectSpawnExit(ran, 0);
      expect(ran.stdout).toContain("jig rollback left it");
      expect(m.record().sequence).toBe(2);
      await expectUpgraded(m, 3, "3");
    });

    test.concurrent("a number that no release has, and a list published under another number", async () => {
      using m = await onTwo();
      await expectRefused(m, "HTTP 404", "9");
      const three = m.publish("three", 3);
      writeFileSync(
        join(
          m.web,
          "github.com/jig-harness/jig/releases/download/release-3/manifest.json",
        ),
        readFileSync(join(m.publish("four", 4), "manifest.json")),
      );
      expect(three).toBeDefined();
      await expectRefused(m, "release 3 was asked for", "3");
    });

    test.concurrent("a number and a folder together, and a lower number", async () => {
      using m = await onTwo();
      const { two } = m;
      await expectRefused(m, "neither a release number", "3", "--release", two);
      m.publish("one", 1);
      await expectRefused(m, "not newer than the installed release 2", "1");
    });

    test.concurrent("an installation with a key of its own follows no channel, and says how to go on", async () => {
      using m = trustMachine();
      expectSpawnExit(await m.install(m.publish("two", 2)), 0);
      await expectRefused(m, "follows no channel.*--release <folder>");
      expect(m.asked).toEqual([]);
    });
  });

  describe("refused, and nothing installed is touched", () => {
    test.concurrent.each([
      [buildName(), "was changed"],
      ["jig-plugin.tar", "was changed"],
      ["jig-dispatcher.tar", "was changed"],
    ])("a changed file: %s", async (name, reason) => {
      using m = await onTwo();
      m.show("stable", { release: m.publish("three", 3) });
      m.setFaults([
        {
          path: `vthree/${name}`,
          change: (bytes) => {
            const other = Buffer.from(bytes);
            other[other.length - 1] = (other.at(-1) ?? 0) ^ 1;
            return other;
          },
        },
      ]);
      await expectRefused(m, `${name} ${reason}`);
      m.setFaults([]);
      await expectUpgraded(m, 3);
    });

    test.concurrent("a file that is shorter than the list says", async () => {
      using m = await onTwo();
      m.show("stable", { release: m.publish("three", 3) });
      m.setFaults([
        {
          path: "jig-plugin.tar",
          change: (bytes) => bytes.subarray(0, -1),
        },
      ]);
      await expectRefused(
        m,
        "jig-plugin.tar has \\d+ bytes, and the signed list",
      );
    });

    test.concurrent("an unknown key", async () => {
      using m = await onTwo();
      m.show("stable", { release: m.publish("three", 3, { foreign: true }) });
      await expectRefused(m, "signed by an unknown key");
    });

    test.concurrent("a list signed with the spare key", async () => {
      using m = await onTwo();
      m.show("stable", {
        release: m.publish("three", 3, { key: m.spare.privateKey }),
      });
      await expectRefused(
        m,
        "signed with the spare key, which signs no release",
      );
    });

    test.concurrent("a list that was changed after signing", async () => {
      using m = await onTwo();
      m.show("stable", { release: m.publish("three", 3) });
      m.setFaults([
        {
          path: "stable/release/manifest.json",
          change: (bytes) =>
            Buffer.from(
              bytes.toString("utf8").replace('"sequence":3', '"sequence":4'),
            ),
        },
      ]);
      await expectRefused(m, "signature is wrong");
    });

    test.concurrent("a withdrawn key", async () => {
      using m = await onTwo();
      const next = changeFrom(1, m.main, m.spare);
      m.show("stable", {
        release: m.publish("three", 3),
        keyChanges: [next.line],
      });
      await expectRefused(m, "release 3 is signed with a withdrawn key");
    });

    test.concurrent.each(["main", "spare"] as const)(
      "a withdrawn release, by a notice signed with the %s key",
      async (by) => {
        using m = await onTwo();
        const three = m.publish("three", 3);
        m.show("stable", {
          release: three,
          withdrawals: [withdrawal([m.named(three)], m[by])],
        });
        await expectRefused(
          m,
          "release 3 was withdrawn on 2027-02-01: It loses results\\.",
        );
        await expectRefused(m, "release 3 was withdrawn", "3");
        // It was refused before anything of it was fetched.
        expect(m.asked.filter((path) => path.includes("/vthree/"))).toEqual([]);
        await expectRefused(m, "release 3 was withdrawn", "--release", three);
        // The next release is installed as ever.
        m.show("stable", { release: m.publish("four", 4) });
        await expectUpgraded(m, 4);
      },
    );

    test.concurrent("another list under the number of a withdrawn release is refused as well, and said to be another", async () => {
      using m = await onTwo();
      const three = m.publish("three", 3);
      const forged = m.publish("forged", 3);
      m.show("stable", {
        release: forged,
        withdrawals: [withdrawal([m.named(three)], m.main)],
      });
      await expectRefused(m, "release 3 was withdrawn.*may be forged");
    });

    test.concurrent("an older list, from an old copy of the channel", async () => {
      using m = await onTwo();
      const three = m.publish("three", 3);
      m.show("stable", { release: three });
      const old = m.copyOfChannels();
      m.show("stable", { release: m.publish("four", 4) });
      // The machine reads the newer list, and its files don't arrive.
      m.setFaults([{ path: "jig-plugin.tar", status: 503 }]);
      await expectRefused(m, "HTTP 503");
      m.setFaults([]);
      old();
      await expectRefused(
        m,
        "names release 3 as its newest, and this machine has seen release 4",
      );
    });

    test.concurrent("an older list than the installed release", async () => {
      using m = await onTwo();
      m.show("latest", { release: m.publish("one", 1) });
      await expectRefused(
        m,
        "release 1 is not newer than the installed release 2",
        "--channel",
        "latest",
      );
      expect(m.seen().channel).toBe("stable");
    });

    test.concurrent("the channel that was asked for is followed only once its release is in force", async () => {
      using m = await onTwo();
      m.show("latest", { release: m.publish("three", 3) });
      m.setFaults([{ path: "vthree/jig-plugin.tar", status: 503 }]);
      await expectRefused(m, "HTTP 503", "--channel", "latest");
      expect(m.seen().channel).toBe("stable");
      m.setFaults([]);
      await expectUpgraded(m, 3, "--channel", "latest");
      expect(m.seen().channel).toBe("latest");
    });

    test.concurrent("a withdrawal that another command learns while the release is downloaded", async () => {
      using m = await onTwo();
      const three = m.publish("three", 3);
      const isAsked = Promise.withResolvers<void>();
      const goesOn = Promise.withResolvers<void>();
      m.show("stable", { release: three });
      m.setFaults([
        {
          path: "vthree/jig-dispatcher.tar",
          asked: isAsked.resolve,
          until: goesOn.promise,
        },
      ]);
      const ran = upgrade(m);
      await isAsked.promise;
      m.show("stable", { withdrawals: [withdrawal([m.named(three)], m.main)] });
      const doctor = await m.jig(["doctor", "--json"]);
      expect(m.seen().withdrawals, doctor.stdout).toHaveLength(1);
      goesOn.resolve();
      const refused = await ran;
      expectSpawnExitNot(refused, 0);
      expect(refused.stderr).toContain("release 3 was withdrawn");
      expect(m.record().sequence).toBe(2);
    });

    test.concurrent("two lists with one number", async () => {
      using m = await onTwo();
      m.show("stable", { release: m.publish("three", 3) });
      m.setFaults([{ path: "jig-plugin.tar", status: 503 }]);
      await expectRefused(m, "HTTP 503");
      m.setFaults([]);
      m.show("stable", { release: m.publish("other", 3) });
      await expectRefused(m, "two different lists with the release number 3");
    });

    test.concurrent.each([
      ["withdrawals.jsonl", "the withdrawals of the channel stable"],
      ["key-changes.jsonl", "the key changes of the channel stable"],
    ])(
      "a channel without its %s: that is never read as none",
      async (file, what) => {
        using m = await onTwo();
        m.show("stable", { release: m.publish("three", 3) });
        m.setFaults([{ path: file, status: 404 }]);
        await expectRefused(m, `${what} \\(HTTP 404\\)`);
      },
    );

    test.concurrent("a file that the list says is on another host than GitHub's", async () => {
      using m = await onTwo();
      const three = m.publish("three", 3, {
        list: (list) =>
          JSON.parse(
            JSON.stringify(list).replaceAll("//github.com/", "//example.org/"),
          ),
      });
      m.show("stable", { release: three });
      await expectRefused(m, "unexpected download host example.org");
      expect(m.asked.some((path) => path.includes("example.org"))).toBe(false);
    });

    test.concurrent("a redirect to an address without TLS, and to another host", async () => {
      using m = await onTwo();
      m.show("stable", { release: m.publish("three", 3) });
      for (const to of [
        "http://github.com/x",
        "https://example.test/x",
        "https://127.0.0.1/x",
      ]) {
        m.setFaults([{ path: "jig-plugin.tar", to }]);
        await expectRefused(m, "authority-unverified");
      }
    });
  });

  describe("a download that stops halfway", () => {
    test.concurrent.each([buildName(), "jig-plugin.tar", "jig-dispatcher.tar"])(
      "%s: the running set stays, and the next upgrade works",
      async (name) => {
        using m = await onTwo();
        m.show("stable", { release: m.publish("three", 3) });
        m.setFaults([{ path: `vthree/${name}`, cutAfter: 100 }]);
        await expectRefused(m, "nothing was installed");
        m.setFaults([]);
        await expectUpgraded(m, 3);
      },
    );

    test.concurrent.each([
      "withdrawals.jsonl",
      "key-changes.jsonl",
      "manifest.json",
    ])(
      "%s of the channel, cut at the end of a line: fewer lines are not taken for all",
      async (name) => {
        using m = await onTwo();
        const three = m.publish("three", 3);
        const other = m.publish("other", 9);
        const first = withdrawal([m.named(other)], m.main);
        const next = changeFrom(1, m.main, m.spare);
        m.show("stable", {
          release: three,
          withdrawals: [first, withdrawal([m.named(three)], m.main)],
          keyChanges:
            name === "key-changes.jsonl"
              ? [next.line, changeFrom(2, next.main, next.spare).line]
              : [],
        });
        m.setFaults([
          {
            path: `stable/release/${name}`,
            cutAfter:
              name === "withdrawals.jsonl" ? first.length : next.line.length,
          },
        ]);
        await expectRefused(m, "dependency-unavailable");
        expect(m.seen().keyChanges).toEqual([]);
        // A whole file of withdrawals counts also when no list came with it.
        expect(m.seen().withdrawals).toHaveLength(
          name === "manifest.json" ? 2 : 0,
        );
      },
    );

    test.concurrent("what a killed download left goes with the next one", async () => {
      using m = await onTwo();
      m.show("stable", { release: m.publish("three", 3) });
      m.rig({ cut: { command: "upgrade", at: 14, how: "before" } });
      const before = m.installed();
      const ran = await upgrade(m);
      expect(ran.signalCode).toBe("SIGKILL");
      expect(m.installed()).toEqual(before);
      expect(m.downloads()).toHaveLength(1);
      m.rig();
      await expectUpgraded(m, 3);
    });
  });

  describe("key changes", () => {
    test.concurrent("a machine that missed two key changes reaches the newest release, goes back and comes again", async () => {
      using m = await onTwo();
      const { two } = m;
      const first = changeFrom(1, m.main, m.spare, [m.named(two)]);
      const second = changeFrom(2, first.main, first.spare, [m.named(two)]);
      const four = m.publish("four", 4, { key: second.main.privateKey });
      m.show("stable", {
        release: four,
        keyChanges: [first.line, second.line],
      });
      await expectUpgraded(m, 4);
      expect(m.record()).toMatchObject({
        trustedKey: second.main.text,
        keyChanges: 2,
        kept: { sequence: 2, trustedKey: m.main.text },
      });
      // Nothing but the record says with which key each set is checked.
      expectSpawnExit(await m.jig(["rollback"]), 0);
      expect(m.record()).toMatchObject({
        sequence: 2,
        trustedKey: m.main.text,
        keyChanges: 2,
      });
      expectSpawnExit(await m.jig(["verify"]), 0);
      await expectUpgraded(m, 4, "4");
    });

    test.concurrent("a key change signed with the main key", async () => {
      using m = await onTwo();
      const next = changeFrom(1, m.main, m.main);
      m.show("stable", {
        release: m.publish("three", 3, { key: next.main.privateKey }),
        keyChanges: [next.line],
      });
      await expectRefused(
        m,
        "key change 1 is signed with the main key, and only the spare key can sign one",
      );
      expect(m.seen().keyChanges).toEqual([]);
    });

    test.concurrent("a second key change signed with the first spare, which no longer counts", async () => {
      using m = await onTwo();
      const first = changeFrom(1, m.main, m.spare);
      const second = changeFrom(2, first.main, m.spare);
      m.show("stable", {
        release: m.publish("three", 3, { key: second.main.privateKey }),
        keyChanges: [first.line, second.line],
      });
      await expectRefused(m, "signed with a key that no longer counts");
    });

    test.concurrent("a gap in the numbers, and a number twice", async () => {
      using m = await onTwo();
      const first = changeFrom(1, m.main, m.spare);
      const third = changeFrom(3, first.main, first.spare);
      m.show("stable", {
        release: m.publish("three", 3, { key: third.main.privateKey }),
        keyChanges: [first.line, third.line],
      });
      await expectRefused(m, "key change 2 is missing");
      const again = changeFrom(1, first.main, first.spare);
      m.show("stable", { keyChanges: [first.line, again.line] });
      await expectRefused(m, "key change 2 is missing");
      expect(m.seen().keyChanges).toEqual([]);
    });

    test.concurrent("a key change that withdraws another key, or brings an earlier one back", async () => {
      using m = await onTwo();
      const three = m.publish("three", 3);
      const wrong = changeFrom(1, makeKeys(), m.spare);
      m.show("stable", { release: three, keyChanges: [wrong.line] });
      await expectRefused(m, "withdraws another key than the main key");
      const back = keyChange(
        1,
        m.main,
        { main: makeKeys(), spare: m.spare },
        m.spare,
      );
      m.show("stable", { keyChanges: [back] });
      await expectRefused(m, "brings back a key that was used before");
    });

    test.concurrent("a release signed with the old key counts only when the newest key change names its list", async () => {
      using m = await onTwo();
      const three = m.publish("three", 3);
      const four = m.publish("four", 4);
      const forged = m.publish("forged", 4);
      const first = changeFrom(1, m.main, m.spare, [
        m.named(three),
        m.named(four),
      ]);
      m.show("stable", { release: forged, keyChanges: [first.line] });
      await expectRefused(m, "signed with a withdrawn key");
      m.show("stable", { release: four });
      await expectUpgraded(m, 3, "3");
      // The next key change names it no more.
      const second = changeFrom(2, first.main, first.spare);
      m.show("stable", { keyChanges: [first.line, second.line] });
      await expectRefused(m, "key change 2 does not name it");
    });

    test.concurrent("a number that a thief pushed up binds no machine after the key change", async () => {
      using m = await onTwo();
      const forged = m.publish("forged", 1_000_000);
      m.show("stable", { release: forged });
      m.setFaults([{ path: "jig-plugin.tar", status: 503 }]);
      await expectRefused(m, "HTTP 503");
      expect(m.seen().newest.stable?.sequence).toBe(1_000_000);
      m.setFaults([]);
      const next = changeFrom(1, m.main, m.spare);
      m.show("stable", {
        release: m.publish("three", 3, { key: next.main.privateKey }),
        keyChanges: [next.line],
      });
      await expectUpgraded(m, 3);
    });

    test.concurrent("a forged release in force is not repaired from here: a person is told to set the machine up anew", async () => {
      using m = await onTwo();
      m.show("stable", { release: m.publish("forged", 1_000_000) });
      await expectUpgraded(m, 1_000_000);
      const next = changeFrom(1, m.main, m.spare);
      const three = m.publish("three", 3, { key: next.main.privateKey });
      m.show("stable", { release: three, keyChanges: [next.line] });
      const anew =
        "release 3 is not newer than the installed release 1000000, which is signed with a withdrawn key and may be forged.*Set the machine up anew";
      await expectRefused(m, anew);
      await expectRefused(m, anew, "--release", three);
      // Set up anew it follows the same channel.
      expectSpawnExit(await m.jig(["uninstall", "--machine", "--yes"]), 0);
      writeFileSync(join(three, "key-changes.jsonl"), next.line);
      expectSpawnExit(await m.follow(three), 0);
      expect(m.record().sequence).toBe(3);
    });
  });

  test.concurrent.each([
    ["dispatcher", "main.js"],
    ["plugin", ".claude-plugin/plugin.json"],
  ] as const)(
    "a damaged %s is named with the command that repairs it, and then the upgrade goes on",
    async (part, name) => {
      using m = await onTwo();
      const file = join(m.record()[part].path, name);
      chmodSync(file, 0o644);
      writeFileSync(file, "changed\n");
      m.show("stable", { release: m.publish("three", 3) });
      const ran = await upgrade(m);
      expectSpawnExitNot(ran, 0);
      expect(m.record().sequence).toBe(2);
      expect(ran.stderr).toContain("Make it whole with `jig upgrade 2`");
      await expectUpgraded(m, 2, "2");
      await expectUpgraded(m, 3);
    },
  );

  describe("the folder for downloads", () => {
    test.concurrent("a link in its place is refused, and nothing behind it is touched", async () => {
      using m = await onTwo();
      const mine = m.at("mine");
      mkdirSync(mine);
      writeFileSync(join(mine, "photo"), "mine");
      rmSync(join(m.harness, "downloads"), { recursive: true, force: true });
      symlinkSync(mine, join(m.harness, "downloads"));
      expectSpawnExit(await upgrade(m), 0, "nothing to download");
      expect(readdirSync(mine)).toEqual(["photo"]);
      m.show("stable", { release: m.publish("three", 3) });
      const ran = await upgrade(m);
      expectSpawnExitNot(ran, 0);
      expect(ran.stderr).toContain("is not a folder of its own");
      expect(readdirSync(mine)).toEqual(["photo"]);
      expect(m.record().sequence).toBe(2);
    });

    test.concurrent("only what a download left there goes", async () => {
      using m = await onTwo();
      const folder = join(m.harness, "downloads");
      mkdirSync(join(folder, "release-cut"), { recursive: true });
      writeFileSync(join(folder, "mine"), "mine");
      expectSpawnExit(await upgrade(m), 0);
      expect(m.downloads()).toEqual(["mine"]);
    });

    test.concurrent("a file is read no further than the size that the list names", async () => {
      using m = await onTwo();
      m.show("stable", { release: m.publish("three", 3) });
      m.setFaults([
        {
          path: "vthree/jig-plugin.tar",
          change: (bytes) => Buffer.concat([bytes, Buffer.from("x")]),
        },
      ]);
      await expectRefused(
        m,
        /jig-plugin\.tar \((\d+) bytes in the signed list\) exceeds maximum size/,
      );
    });
  });

  describe("what was seen is never forgotten", () => {
    test.concurrent("a withdrawal is learnt also when the channel shows no list", async () => {
      using m = await onTwo();
      const notice = withdrawal([m.named(m.two)], m.spare);
      m.show("stable", { withdrawals: [notice] });
      m.setFaults([{ path: "stable/release/manifest.json", status: 503 }]);
      const { checkedAtMs } = m.seen();
      await expectRefused(m, "HTTP 503");
      expect(m.seen().withdrawals).toEqual([notice]);
      expect(m.seen().checkedAtMs).toBe(checkedAtMs);
    });

    test.concurrent("a channel that shows fewer key changes is an old copy", async () => {
      using m = await onTwo();
      const old = m.copyOfChannels();
      const next = changeFrom(1, m.main, m.spare);
      m.show("stable", {
        release: m.publish("three", 3, { key: next.main.privateKey }),
        keyChanges: [next.line],
      });
      await expectUpgraded(m, 3);
      const { checkedAtMs } = m.seen();
      old();
      m.show("stable", { release: m.publish("four", 4) });
      await expectRefused(
        m,
        "shows 0 key changes and this machine has seen 1, so it is an old copy",
      );
      expect(m.seen().checkedAtMs).toBe(checkedAtMs);
      expect(m.seen().keyChanges).toEqual([next.line]);
    });

    test.concurrent("a channel that leaves a withdrawal out is an old copy, and the release stays withdrawn", async () => {
      using m = await onTwo();
      const three = m.publish("three", 3);
      m.show("stable", {
        release: three,
        withdrawals: [withdrawal([m.named(three)], m.main)],
      });
      await expectRefused(m, "release 3 was withdrawn");
      m.show("stable", { withdrawals: [] });
      await expectRefused(
        m,
        "leaves out 1 withdrawal that this machine has seen",
      );
      await expectRefused(m, "release 3 was withdrawn", "--release", three);
    });

    test.concurrent("a withdrawal signed with a key that was withdrawn later no longer counts, and the channel may drop it", async () => {
      using m = await onTwo();
      const three = m.publish("three", 3);
      const notice = withdrawal([m.named(three)], m.main);
      m.show("stable", { release: three, withdrawals: [notice] });
      await expectRefused(m, "release 3 was withdrawn");
      const next = changeFrom(1, m.main, m.spare, [m.named(three)]);
      m.show("stable", { keyChanges: [next.line], withdrawals: [] });
      await expectUpgraded(m, 3);
      // It can never count again, so it is not kept either.
      expect(m.seen().withdrawals).toEqual([]);
      // Signed again with the new key it counts.
      m.show("stable", {
        withdrawals: [withdrawal([m.named(three)], next.main)],
      });
      const doctor = await m.jig(["doctor", "--json"]);
      expect(doctor.stdout).toContain("release 3 was withdrawn");
    });

    test.concurrent("of two key changes with one number the first stays, and a person is told", async () => {
      using m = await onTwo();
      const next = changeFrom(1, m.main, m.spare);
      m.show("stable", {
        release: m.publish("three", 3, { key: next.main.privateKey }),
        keyChanges: [next.line],
      });
      await expectUpgraded(m, 3);
      const other = changeFrom(1, m.main, m.spare);
      m.show("stable", {
        release: m.publish("four", 4, { key: other.main.privateKey }),
        keyChanges: [other.line],
      });
      await expectRefused(
        m,
        "two different key changes with the number 1, both signed with the spare key",
      );
      expect(m.seen().keyChanges).toEqual([next.line]);
    });

    test.concurrent("a withdrawal signed with a key nobody knows, and one that stands twice", async () => {
      using m = await onTwo();
      const three = m.publish("three", 3);
      m.show("stable", {
        release: three,
        withdrawals: [withdrawal([m.named(three)], makeKeys())],
      });
      await expectRefused(m, "a withdrawal is signed by an unknown key");
      const notice = withdrawal([{ ...m.named(three), sequence: 9 }], m.main);
      m.show("stable", { withdrawals: [notice, notice] });
      await expectRefused(m, "stands twice");
    });

    test.concurrent.each([
      ["removed", undefined, "is gone"],
      ["emptied", "{}\n", "is not valid"],
    ])(
      "a trust.json that was %s stops the upgrade and is not made anew",
      async (_how, text, reason) => {
        using m = await onTwo();
        m.show("stable", { release: m.publish("three", 3) });
        if (text === undefined) await Bun.file(m.trustFile).delete();
        else writeFileSync(m.trustFile, text);
        await expectRefused(m, reason);
        const doctor = await m.jig(["doctor", "--offline"]);
        expect(doctor.stdout).toMatch(
          new RegExp(`FAIL {2}trust:release: .*${reason}`),
        );
      },
    );

    test.concurrent("an older trust.json than the installation followed", async () => {
      using m = await onTwo();
      const first = readFileSync(m.trustFile);
      const next = changeFrom(1, m.main, m.spare);
      m.show("stable", {
        release: m.publish("three", 3, { key: next.main.privateKey }),
        keyChanges: [next.line],
      });
      await expectUpgraded(m, 3);
      writeFileSync(m.trustFile, first);
      await expectRefused(m, "it has 0 key changes, and 1 were followed");
    });

    test.concurrent("a folder carried by hand brings its key changes and withdrawals, and may be older than the machine", async () => {
      using m = await onTwo();
      const next = changeFrom(1, m.main, m.spare);
      const three = m.publish("three", 3, { key: next.main.privateKey });
      await expectRefused(m, "signed by an unknown key", "--release", three);
      writeFileSync(join(three, "key-changes.jsonl"), next.line);
      await expectUpgraded(m, 3, "--release", three);
      const four = m.publish("four", 4, { key: next.main.privateKey });
      await expectUpgraded(m, 4, "--release", four);
      const five = m.publish("five", 5, { key: next.main.privateKey });
      const notice = withdrawal([m.named(five)], next.spare);
      writeFileSync(join(five, "withdrawals.jsonl"), notice);
      await expectRefused(m, "release 5 was withdrawn", "--release", five);
      // It was learnt although the release was turned down.
      expect(m.seen().withdrawals).toEqual([notice]);
    });
  });

  describe("the way back", () => {
    test.concurrent("a kept release that was withdrawn does not return by jig rollback", async () => {
      using m = await onTwo();
      const { two } = m;
      m.show("stable", { release: m.publish("three", 3) });
      await expectUpgraded(m, 3);
      m.show("stable", { withdrawals: [withdrawal([m.named(two)], m.main)] });
      await m.jig(["doctor"]);
      const before = m.installed();
      const ran = await m.jig(["rollback"]);
      expectSpawnExit(ran, 4);
      expect(ran.stderr).toContain("release 2 was withdrawn");
      // Release 3 is whole, so nothing has to be installed again.
      expect(ran.stderr).not.toContain("install the tested set again");
      expect(m.installed()).toEqual(before);
    });

    test.concurrent("after an upgrade across a key change that fails its check, the kept release returns by itself", async () => {
      using m = await onTwo();
      const next = changeFrom(1, m.main, m.spare);
      m.show("stable", {
        release: m.publish("three", 3, {
          key: next.main.privateKey,
          dispatcherFiles: { "main.js": "process.exit(1);\n" },
        }),
        keyChanges: [next.line],
      });
      const ran = await upgrade(m);
      expectSpawnExitNot(ran, 0);
      expect(ran.stderr).toContain("release 2 is in force again");
      expect(m.record()).toMatchObject({
        sequence: 2,
        trustedKey: m.main.text,
      });
      expectSpawnExit(await m.jig(["verify"]), 0);
      expect(m.seen().keyChanges).toEqual([next.line]);
    });
  });

  describe("no contact for a while", () => {
    test.concurrent("an install from a folder is no check, and nobody can say that it is", async () => {
      using m = trustMachine();
      const two = m.publish("two", 2);
      const given = ["--spare-key", m.spareFile, "--channel", "stable"];
      expectSpawnExit(await m.install(two, [...given, "--downloaded"]), 2);
      expectSpawnExit(await m.install(two, given), 0);
      expect(m.seen().checkedAtMs).toBeUndefined();
    });

    const at = (m: TrustMachine, days: number) =>
      (m.seen().checkedAtMs ?? 0) + days * DAY_MS;
    const WARNING = /the last successful check .* was 14 days ago/;

    test.concurrent("after 14 days jig warns, and keeps working", async () => {
      using m = await onTwo();
      const verify = async (nowMs: number) => {
        m.rig({ nowMs });
        return m.jig(["verify"]);
      };
      const checkedAt = at(m, 0);
      const before = await verify(checkedAt + 14 * DAY_MS);
      expectSpawnExit(before, 0);
      expect(before.stderr).not.toContain("check for withdrawn releases");
      const after = await verify(checkedAt + 14 * DAY_MS + 1);
      expectSpawnExit(after, 0);
      expect(after.stderr).toMatch(WARNING);
      expect(after.stdout).toContain("release 2: verified");
      const doctor = await m.jig(["doctor", "--offline", "--json"]);
      const { checks } = JSON.parse(doctor.stdout) as {
        checks: { id: string; status: string; detail: string }[];
      };
      expect(checks.find(({ id }) => id === "trust:channel")).toMatchObject({
        status: "warn",
        detail: expect.stringMatching(WARNING),
      });
      expect(checks.find(({ id }) => id === "trust:release")?.status).toBe(
        "pass",
      );
    });

    test.concurrent("a doctor that reaches the channel ends the warning, and one that is turned away does not", async () => {
      using m = await onTwo();
      const late = at(m, 20);
      m.rig({ nowMs: late });
      m.setFaults([{ path: "withdrawals.jsonl", status: 503 }]);
      const away = await m.jig(["doctor"]);
      expect(away.stdout).toMatch(/WARN {2}trust:channel: .*HTTP 503.*20 days/);
      m.setFaults([]);
      const there = await m.jig(["doctor"]);
      expect(there.stdout).toContain("pass  trust:channel: ");
      expect(m.seen().checkedAtMs).toBe(late);
    });

    test.concurrent("a channel that shows less than this machine has seen fails the doctor, and a network that is away does not", async () => {
      using m = await onTwo();
      const next = changeFrom(1, m.main, m.spare, [m.named(m.two)]);
      m.show("stable", { keyChanges: [next.line] });
      const said = async () => (await m.jig(["doctor"])).stdout;
      expect(await said()).toContain("pass  trust:channel: ");
      const other = changeFrom(1, m.main, m.spare, [m.named(m.two)]);
      for (const [keyChanges, reason] of [
        [[], "it is an old copy"],
        [[other.line], "two different key changes with the number 1"],
      ] as const) {
        m.show("stable", { keyChanges });
        expect(await said()).toMatch(
          new RegExp(`FAIL {2}trust:channel: .*${reason}`),
        );
      }
      m.setFaults([{ path: "withdrawals.jsonl", status: 503 }]);
      expect(await said()).toMatch(/WARN {2}trust:channel: .*HTTP 503/);
      // It blocks nothing.
      expectSpawnExit(await m.jig(["verify"]), 0);
    });

    test.concurrent("a check that lies in the future is not trusted", async () => {
      using m = await onTwo();
      m.rig({ nowMs: at(m, -2) });
      const ran = await m.jig(["verify"]);
      expectSpawnExit(ran, 0);
      expect(ran.stderr).toContain("lies in the future");
    });
  });

  test.concurrent("jig doctor reads the withdrawals: a withdrawn release in force fails, and keeps working", async () => {
    using m = await onTwo();
    const { two } = m;
    m.show("stable", { withdrawals: [withdrawal([m.named(two)], m.spare)] });
    const ran = await m.jig(["doctor"]);
    expectSpawnExitNot(ran, 0);
    expect(ran.stdout).toMatch(
      /FAIL {2}trust:release: release 2 was withdrawn on 2027-02-01: It loses results\. It keeps[\s\S]*fix: jig upgrade, or jig rollback when no newer release is there/,
    );
    expectSpawnExit(await m.jig(["verify", "--managed"]), 0);
    m.show("stable", { release: m.publish("three", 3) });
    await expectUpgraded(m, 3);
  });
});
