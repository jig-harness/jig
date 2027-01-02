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
  async function run(
    script: string,
    publisher: Publisher,
    managed: boolean,
    extra: Record<string, string> = {},
  ) {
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
          ...extra,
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

  for (const [says, sent] of [
    ["none", true],
    ["nothing", false],
  ] as const)
    it(`a drive's push to an organization without a registry is ${sent ? "sent" : "refused"} when the operator says ${says} of it`, async () => {
      const publisher = PUBLISHERS["guarded-push"];
      if (publisher === undefined) throw new Error("no such publisher");
      const r = await run("guarded-push", publisher, false, {
        JIG_TEST_OPERATOR_SAYS: says,
      });
      expect({ sent: r.sent, stderr: r.stderr }).toMatchObject({ sent });
      if (sent) expect(r.stderr).not.toContain("authority-unverified");
      else {
        expectSpawnExitNot(r, 0);
        expect(r.stderr).toContain("only if nobody runs a hub for it");
      }
    }, 60_000);

  it("a drive's push is sent beside Linear while the repository is unmanaged, and refused once it is managed", async () => {
    const publisher = PUBLISHERS["guarded-push"];
    if (publisher === undefined) throw new Error("no such publisher");
    const overlay = join(scratch, "linear.yaml");
    writeFileSync(overlay, "issue_tracker:\n  adapter: linear\n  team: APP\n");
    for (const managed of [false, true]) {
      const r = await run("guarded-push", publisher, managed, {
        JIG_OVERLAY: overlay,
      });
      expect({ sent: r.sent, stderr: r.stderr }).toMatchObject({
        sent: !managed,
      });
      expect(r.stderr.includes("it is managed")).toBe(managed);
    }
  }, 60_000);

  type LoopMode = "unmanaged" | "managed" | "becomes-managed";
  async function runLoop(mode: LoopMode) {
    const bin = join(scratch, `loop-${made++}`);
    const log = join(bin, "sent");
    mkdirSync(bin);
    writeFakeProgram(
      join(bin, "gh"),
      `#!/usr/bin/env bash
if [ "$1 $2" = "repo view" ]; then echo acme/app; exit 0; fi
printf '%s\\n' "gh $1" >> '${log}'
`,
    );
    writeFakeProgram(
      join(bin, "git"),
      `#!/usr/bin/env bash
if [ "$1" = push ]; then printf '%s\\n' "git push" >> '${log}'; exit 0; fi
exec '${GIT}' "$@"
`,
    );
    const repo = makeScratchRepo(`loop-repo-${made++}`);
    expectSpawnExit(
      Bun.spawnSync(
        [GIT, "config", "remote.origin.url", "https://github.com/acme/app.git"],
        { cwd: repo.dir, env: gitCleanEnv() },
      ),
      0,
    );
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        join(import.meta.dir, "fixtures", "local-forge-program.ts"),
        mode,
      ],
      {
        cwd: repo.dir,
        env: {
          ...gitCleanEnv(),
          PATH: [bin, process.env.PATH].join(delimiter),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expectSpawnExit(child, 0);
    const { answers, allowed, operations } = JSON.parse(
      child.stdout.toString(),
    ) as {
      answers: Record<string, { ok?: boolean; reason?: string }>;
      allowed: number;
      operations: string[];
    };
    const sent = existsSync(log)
      ? readFileSync(log, "utf8").trim().split("\n")
      : [];
    return { answers, allowed, operations, sent };
  }

  it("refuses the level-1 loop's push, reply and resolution on a managed target", async () => {
    const { answers, allowed, sent } = await runLoop("managed");
    expect(allowed).toBe(0);
    expect(sent).toEqual([]);
    for (const answer of Object.values(answers))
      expect(JSON.stringify(answer)).toContain("authority-unverified");
  });

  it("sends the level-1 loop's push, reply and resolution while the target is unmanaged", async () => {
    const { answers, allowed, sent } = await runLoop("unmanaged");
    expect(allowed).toBe(3);
    expect(sent).toEqual(["git push", "gh api", "gh api"]);
    for (const answer of Object.values(answers))
      expect(JSON.stringify(answer)).toContain('"ok":true');
  });

  it("re-reads authority in one run: the first publication is sent and a later one refuses once the target becomes managed", async () => {
    // One process proves the target unmanaged for its first publication,
    // then the target becomes managed before the next write. The guard must
    // read GitHub again (the earlier proof is not reused) and refuse the
    // second and third writes with nothing sent — not merely check at run
    // start.
    const { answers, allowed, operations, sent } =
      await runLoop("becomes-managed");
    expect(allowed).toBe(1);
    expect(sent).toEqual(["git push"]);
    expect(answers.push).toEqual({ ok: true });
    for (const key of ["reply", "resolve"]) {
      expect(JSON.stringify(answers[key])).toContain("authority-unverified");
      expect(JSON.stringify(answers[key])).toContain("it is managed");
    }
    // The proof read the repository on the first publication and again on
    // the refused one — the second read is what saw the change.
    const reads = operations.filter((op) => op === "GET repos/acme/app");
    expect(reads.length).toBeGreaterThanOrEqual(2);
  });

  describe("a push whose target becomes managed while its pre-push hook runs", () => {
    async function push(marker: string, managedInHook: boolean) {
      const repo = makeScratchRepo(`hook-repo-${made++}`);
      expectSpawnExit(
        Bun.spawnSync(
          [
            GIT,
            "config",
            "remote.origin.url",
            "https://github.com/acme/app.git",
          ],
          { cwd: repo.dir, env: gitCleanEnv() },
        ),
        0,
      );
      const { dir, stateDir } = writeFixture(
        { head: repo.head, threads: [] },
        repo.dir,
      );
      for (const name of readdirSync(dir).filter((n) => n.endsWith(".json")))
        writeFileSync(
          join(dir, name),
          readFileSync(join(dir, name), "utf8")
            .replaceAll("example-org", "acme")
            .replaceAll("example-repo", "app"),
        );
      const bin = join(scratch, `hook-bin-${made++}`);
      mkdirSync(bin);
      const hook = join(bin, "pre-push.sh");
      // The hook window: the target becomes managed while the chain runs,
      // then the chain's last step re-proves authority.
      writeFileSync(
        hook,
        [
          ...(managedInHook ? [`: > "${marker}"`] : []),
          '[ -z "${DRIVE_PR_HOLD_RECHECK_PR+x}" ] && exit 0',
          `${process.execPath} --no-env-file "${PROGRAM}" skill drive-pr push-hold-recheck`,
        ].join("\n"),
      );
      writeFakeProgram(
        join(bin, "git"),
        `#!/usr/bin/env bash
if [ "$1" = "push" ]; then
  sh "${hook}" || { echo "error: failed to push some refs" >&2; exit 1; }
  echo "PUSHED $*" >&2
  exit 0
fi
exec "${GIT}" "$@"
`,
      );
      const mailbox = join(scratch, `hook-mailbox-${made++}`);
      mkdirSync(mailbox);
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          PROGRAM,
          "skill",
          "drive-pr",
          "guarded-push",
          "999",
        ],
        {
          cwd: repo.dir,
          env: {
            ...gitCleanEnv(),
            PATH: [bin, binDir, process.env.PATH].join(delimiter),
            DRIVE_PR_FIXTURES: dir,
            DRIVE_PR_STATE_DIR: stateDir,
            DRIVE_PR_STATE_DIR_IDENTITY: stateDirIdentityToken(stateDir),
            DRIVE_PR_MAILBOX_DIR: mailbox,
            DRIVE_PR_PUSH_VERIFY_TRIES: "2",
            DRIVE_PR_PUSH_VERIFY_INTERVAL: "1",
            JIG_TEST_MANAGES_WHEN_FILE: marker,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { stdout, stderr, exitCode };
    }

    it("aborts the push before it transfers when the target becomes managed during the hook", async () => {
      const marker = join(scratch, `managed-in-hook-${made++}`);
      const r = await push(marker, true);
      expectSpawnExit(r, 1);
      // The late proof's refusal, printed through git's relayed hook output.
      expect(r.stderr).toContain("authority-unverified");
      expect(r.stderr).toContain("it is managed");
      expect(r.stderr).toContain("push-hold-recheck:");
      expect(r.stderr).not.toContain("PUSHED");
    }, 60_000);

    it("pushes when no authority change lands during the hook", async () => {
      const marker = join(scratch, `managed-in-hook-${made++}`);
      const r = await push(marker, false);
      expectSpawnExit(r, 0);
      expect(r.stderr).toContain("PUSHED");
      expect(r.stderr).not.toContain("authority-unverified");
    }, 60_000);
  });
});
