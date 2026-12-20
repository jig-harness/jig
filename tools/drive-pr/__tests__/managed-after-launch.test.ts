/**
 * The scripts of a drive that publish, each run as `jig skill` runs it, with
 * the publication guard (`OP-ID-11`) on a target that becomes managed after
 * the run started: each refuses as `authority-unverified` and sends nothing.
 * `../../packages/harness/publication.test.ts` covers each way of publishing, whatever script uses
 * it; no script of a drive merges.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { unshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import { stateDirIdentityToken } from "../../../packages/harness/src/skills/drive-pr/lib/state/lease.ts";
import {
  announcePolicyEnv,
  binDir,
  type Fixture,
  gitCleanEnv,
  makeScratchRepo,
  REVIEWER_RUN,
  useDrivePrSuite,
  writeFixture,
  writeVerifiedSha,
} from "./drive-pr-harness.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { seedAcceptedLadder } from "./ladder-verdict-fixture.ts";

useDrivePrSuite();

const PROGRAM = join(
  import.meta.dir,
  "../../packages/harness/guarded-skill-program.ts",
);
const GIT = unshimmedGit() ?? "git";

let scratch: string;
let fakes: string;
/** What the fake `git` was asked to push. */
let pushes: string;
let made = 0;

beforeAll(() => {
  scratch = realpathSync.native(
    mkdtempSync(join(tmpdir(), "managed-after-launch-")),
  );
  fakes = join(scratch, "bin");
  pushes = join(scratch, "pushes");
  mkdirSync(fakes);
  // Every git command is the real one's, but a push is only written down.
  writeFakeProgram(
    join(fakes, "git"),
    `#!/usr/bin/env bash
if [ "$1" = push ]; then printf '%s\\n' "$*" >> '${pushes}'; exit 0; fi
exec '${GIT}' "$@"
`,
  );
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

interface Publisher {
  readonly args: (head: string) => readonly string[];
  readonly input?: string;
  readonly fixture?: (head: string) => Fixture;
  /** What the fake forge or the fake `git` was sent, in the fixture's directory. */
  readonly sent: (dir: string) => boolean;
  readonly seed?: (stateDir: string, head: string, dir: string) => void;
  readonly env?: (tree: string) => Record<string, string>;
}

const posted = (dir: string): boolean => existsSync(join(dir, "posted.jsonl"));

const PUBLISHERS: Readonly<Record<string, Publisher>> = {
  "answer-summary-finding": {
    args: () => ["--outcome", "wont-fix", "--fingerprint", "abc123", "999"],
    input: "valid, but docs polish on an unchanged file.",
    sent: posted,
  },
  "mark-ready": {
    args: () => ["999"],
    fixture: (head) => ({ head, threads: [], isDraft: true }),
    sent: (dir) => existsSync(join(dir, "ready-calls")),
  },
  "announce-merge-ready": {
    args: () => ["999"],
    fixture: (head) => ({ head, threads: [], checkRuns: [REVIEWER_RUN] }),
    sent: posted,
    seed: writeVerifiedSha,
    env: announcePolicyEnv,
  },
  "ci-hold": {
    args: (head) => ["ensure", "999", "--expect-head", head],
    sent: (dir) =>
      readFileSync(join(dir, "timeline.json"), "utf8").includes("labeled"),
  },
  "triage-thread": {
    args: () => ["PRRT_a", "999"],
    input: "**rejected** — the caller already checks this.",
    fixture: (head) => ({
      head,
      threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
    }),
    seed: (stateDir) => seedAcceptedLadder(stateDir, "PRRT_a"),
    sent: posted,
  },
  "guarded-push": {
    args: () => ["999"],
    // The pull request's head is in the repository the checkout pushes to.
    seed: (_stateDir, _head, dir) => {
      for (const name of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
        const path = join(dir, name);
        writeFileSync(
          path,
          readFileSync(path, "utf8")
            .replaceAll("example-org", "acme")
            .replaceAll("example-repo", "app"),
        );
      }
    },
    sent: () => existsSync(pushes),
  },
};

describe.skipIf(
  skipsOnWindows("file-system", "the fake programs are POSIX scripts"),
)("a target that became managed after the run started", () => {
  async function run(script: string, publisher: Publisher, managed: boolean) {
    rmSync(pushes, { force: true });
    const repo = makeScratchRepo(`managed-${made++}`);
    expectSpawnExit(
      Bun.spawnSync(
        [GIT, "config", "remote.origin.url", "https://github.com/acme/app.git"],
        { cwd: repo.dir, env: gitCleanEnv() },
      ),
      0,
    );
    const { dir, stateDir } = writeFixture(
      publisher.fixture?.(repo.head) ?? { head: repo.head },
      repo.dir,
    );
    publisher.seed?.(stateDir, repo.head, dir);
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        PROGRAM,
        "skill",
        "drive-pr",
        script,
        ...publisher.args(repo.head),
      ],
      {
        cwd: repo.dir,
        env: {
          ...gitCleanEnv(),
          PATH: [fakes, binDir, process.env.PATH].join(delimiter),
          DRIVE_PR_FIXTURES: dir,
          DRIVE_PR_STATE_DIR: stateDir,
          DRIVE_PR_STATE_DIR_IDENTITY: stateDirIdentityToken(stateDir),
          DRIVE_PR_HANDOFF_DIR: join(stateDir, "handoff"),
          ...publisher.env?.(repo.dir),
          ...(managed ? { JIG_TEST_BECOMES_MANAGED: "1" } : {}),
        },
        stdin: new TextEncoder().encode(publisher.input ?? ""),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { exitCode, stdout, stderr, sent: publisher.sent(dir) };
  }

  for (const [script, publisher] of Object.entries(PUBLISHERS)) {
    it(`${script} publishes while the target is unmanaged`, async () => {
      const r = await run(script, publisher, false);
      expect({ sent: r.sent, stderr: r.stderr }).toMatchObject({
        sent: true,
      });
      expect(r.stderr).not.toContain("authority-unverified");
    }, 60_000);
    it(`${script} refuses and sends nothing once it is managed`, async () => {
      const r = await run(script, publisher, true);
      expectSpawnExitNot(r, 0);
      expect(r.stderr).toContain("authority-unverified: ");
      expect(r.sent).toBe(false);
    }, 60_000);
  }

  for (const managed of [false, true])
    it(`the level-1 loop's push, reply and resolution ${managed ? "are refused and sent nowhere" : "are sent"} on ${managed ? "a managed" : "an unmanaged"} target`, async () => {
      const bin = join(scratch, `loop-${made++}`);
      const log = join(bin, "sent");
      mkdirSync(bin);
      for (const name of ["gh", "git"])
        writeFakeProgram(
          join(bin, name),
          `#!/usr/bin/env bash
if [ "$1 $2" = "repo view" ]; then echo acme/app; exit 0; fi
printf '%s\\n' "${name} $1" >> '${log}'
`,
        );
      const child = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          join(import.meta.dir, "fixtures", "local-forge-program.ts"),
          managed ? "managed" : "unmanaged",
        ],
        {
          cwd: scratch,
          env: {
            ...gitCleanEnv(),
            PATH: [bin, process.env.PATH].join(delimiter),
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expectSpawnExit(child, 0);
      const { answers, asked } = JSON.parse(child.stdout.toString());
      const sent = existsSync(log)
        ? readFileSync(log, "utf8").trim().split("\n")
        : [];
      expect(asked).toBe(3);
      expect(sent).toEqual(managed ? [] : ["git push", "gh api", "gh api"]);
      for (const answer of Object.values(answers))
        expect(JSON.stringify(answer)).toContain(
          managed ? "authority-unverified" : '"ok":true',
        );
    });
});
