// The do-item and followup scripts as a skill text starts them: through the
// plugin's launcher, from the harness compiled and installed outside this
// repository. In an unmanaged repository each duty and each failure leaves
// what the last release that kept these scripts in the plugin left; once the
// repository is managed, though it was not when the run started, every
// publishing step refuses as `authority-unverified` and nothing is sent.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  provenTargets,
  writtenProof,
} from "../../../packages/harness/src/local/admission.ts";
import { LAUNCH_PROOF } from "../../../packages/harness/src/local/launch-proof.ts";
import { APP, NAMED } from "./github-estate.ts";
import {
  CAPTURED,
  CASES,
  Desk,
  marker,
  MERGED,
  type Result,
  SLUG,
  type Starter,
  type Step,
} from "./local-scripts.ts";
import { type Home, installInto, startSuite, type Suite } from "./suite.ts";

const RUNTIME = join(import.meta.dir, "..", "..", "..", "plugin", "runtime");
const SLOW = 60_000;

/** The command a skill text gives, with the plugin's directory filled in. */
const fromRuntime =
  (runtime: string): Starter =>
  ([skill, script]) => [
    process.execPath,
    "--no-env-file",
    `--config=${join(runtime, "bunfig.toml")}`,
    join(runtime, "standalone-harness.ts"),
    "skill",
    skill,
    script,
  ];
const start = fromRuntime(RUNTIME);

/** Each step that publishes, with what it sends: an operation of the tracker, or a call of `gh`. */
const PUBLISHING: Readonly<
  Record<string, { step: Step; sends: string | RegExp }>
> = {
  "the claim": {
    step: ["do-item", "tracker", "claim", "#5"],
    sends: "TrackerAssign",
  },
  "a start": {
    step: [
      ...(["do-item", "tracker", "start", "#5"] as const),
      ...["--to", "factory", "--no-wait"],
    ],
    sends: "TrackerAddAssignee",
  },
  "a comment": {
    step: ["do-item", "tracker", "comment", "#5", "--body-file", "note.md"],
    sends: "TrackerComment",
  },
  "a move to another state": {
    step: ["do-item", "tracker", "transition", "#5", "blocked"],
    sends: "TrackerAddLabels",
  },
  "an edit of the item": {
    step: ["do-item", "tracker", "update", "#5", "--input", "patch.json"],
    sends: "TrackerUpdate",
  },
  "the footprint": {
    step: [
      ...(["do-item", "write-footprint", "#5", "--source", "pickup"] as const),
      ...["--paths", "paths.txt"],
    ],
    sends: "TrackerComment",
  },
  "the follow-up's claim": {
    step: ["followup", "marker", "claim", MERGED, "--repo", SLUG],
    sends: /issues\/999\/comments --input/,
  },
  "the follow-up's end": {
    step: [
      ...(["followup", "marker", "done", MERGED] as const),
      ...["--comment", "50", "--repo", SLUG],
    ],
    sends: /PATCH .*issues\/comments\/50/,
  },
};

describe.skipIf(
  skipsOnWindows(
    "process-lifecycle",
    "the suite's agent and the programs on PATH are shell scripts",
  ),
)("the local skills' scripts in the installed harness", () => {
  let suite: Suite;
  let desk: Desk;
  let installed: Home;

  beforeAll(async () => {
    desk = new Desk();
    await desk.open();
    suite = await startSuite({ withClaudePlugin: true });
    const made = await installInto(suite, "scripts", suite.release, {
      tools: ["codex"],
      forge: "github.com=https://api.github.com",
    });
    expectSpawnExit(made.ran, 0, "jig install");
    installed = made;
    writeFileSync(
      join(dirname(made.recordFile), "registries.json"),
      JSON.stringify(NAMED()),
      { mode: 0o600 },
    );
  }, SLOW);
  afterAll(() => {
    desk?.close();
    suite?.stop();
  });

  test(
    "finds guidance in the installed plugin that launched the skill",
    async () => {
      const root = suite.claudePluginRoot;
      if (root === undefined) throw new Error("Missing Claude plugin fixture");
      const made = await installInto(suite, "two-tools", suite.release, {
        tools: ["codex"],
        extra: ["--tool", `claude-code=${root},${suite.agent}`],
      });
      expectSpawnExit(made.ran, 0, "jig install");
      await desk.prepare({});
      writeFileSync(
        join(desk.checkout, ".config/jig.yaml"),
        "do_item:\n  guidance:\n    - labels: [bug]\n      skills: [jig:review]\n",
      );
      const ran = await desk.run(
        ["do-item", "determine_agent", "issue.json"],
        fromRuntime(join(root, "runtime")),
        made.home,
      );
      expectSpawnExit(ran, 0);
      expect(JSON.parse(ran.stdout).guidance.missing_skills).toEqual([]);
    },
    SLOW,
  );

  describe("leave what v0.442.5 left", () => {
    const captured = JSON.parse(readFileSync(CAPTURED, "utf8")) as Record<
      string,
      Result
    >;

    test("every case was captured", () => {
      expect(Object.keys(captured)).toEqual(Object.keys(CASES));
    });

    for (const [name, given] of Object.entries(CASES))
      test(
        name,
        async () => {
          const result = await desk.result(given, start, installed.home);
          expect(result).toEqual(captured[name] as Result);
        },
        SLOW,
      );
  });

  describe("prove the repository unmanaged before they publish", () => {
    let seen: string[];
    /** A repository with the person's own follow-up claim, and the launch proof a run started in it carries. */
    const launched = async (): Promise<Record<string, string>> => {
      seen = [];
      await desk.prepare({
        world: {
          seen,
          repoLabels: ["Blocked", "bug", "priority: high", "small"],
        },
        comments: [marker(50, "drive-bot")],
      });
      const proof = await provenTargets(
        [{ host: "github.com", owner: APP.owner, name: APP.name }],
        () => ({
          ok: true,
          value: { github: desk.estate.github(), stated: desk.estate.stated() },
        }),
      );
      if (!proof.ok) throw new Error(proof.reason);
      return { [LAUNCH_PROOF]: writtenProof(proof.value) };
    };
    const sent = (what: string | RegExp): boolean =>
      typeof what === "string"
        ? seen.includes(what)
        : [...seen, ...desk.forge.calls()].some((call) => what.test(call));

    for (const [name, { step, sends }] of Object.entries(PUBLISHING))
      test(
        `${name} is sent, and is refused once the repository is managed`,
        async () => {
          const proven = await launched();
          const first = await desk.run(step, start, installed.home, proven);
          expect(sent(sends), first.stderr).toBe(true);

          const env = await launched();
          const before = desk.forge.comments();
          desk.becomesManaged();
          const ran = await desk.run(step, start, installed.home, env);
          expectSpawnExitNot(ran, 0);
          expect(ran.stderr).toContain("jig: authority-unverified: ");
          expect(ran.stderr).toContain("it is managed by a hub");
          expect(sent(sends)).toBe(false);
          expect(desk.world.writes).toEqual([]);
          expect(desk.forge.comments()).toEqual(before);
          expect(desk.estate.fake.defects).toEqual([]);
        },
        SLOW,
      );

    test(
      "a new item is sent, and is sent once the repository is managed",
      async () => {
        const create = [
          ...(["do-item", "tracker", "create"] as const),
          ...["--input", "new.json"],
        ] as const;
        const first = await desk.run(
          create,
          start,
          installed.home,
          await launched(),
        );
        expect(sent("TrackerCreate"), first.stderr).toBe(true);

        const env = await launched();
        desk.becomesManaged();
        const ran = await desk.run(create, start, installed.home, env);
        expect(sent("TrackerCreate"), ran.stderr).toBe(true);
        expect(desk.estate.fake.defects).toEqual([]);
      },
      SLOW,
    );

    test(
      "a claim whose repository becomes managed while it reads the item writes nothing",
      async () => {
        const read: string[] = [];
        await desk.prepare({
          world: {
            beforeReply: async (operation) => {
              if (read.length === 0) desk.becomesManaged();
              read.push(operation ?? "");
            },
          },
        });
        const ran = await desk.run(
          ["do-item", "tracker", "claim", "#5"],
          start,
          installed.home,
        );
        expectSpawnExitNot(ran, 0);
        expect(ran.stderr).toContain("jig: authority-unverified: ");
        expect(read.length).toBeGreaterThan(0);
        expect(desk.world.writes).toEqual([]);
      },
      SLOW,
    );
  });
});
