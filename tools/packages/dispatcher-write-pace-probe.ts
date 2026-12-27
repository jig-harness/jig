// Runs only in the throwaway systemd unit created by dispatcher-write-pace.test.ts.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { requireUnshimmedGit } from "../../lib/test-helpers/unshimmed-git.ts";
import { limitAgents } from "../../packages/dispatcher/src/host/process.ts";
import {
  attemptWorkspace,
  WORKSPACE,
} from "../../packages/dispatcher/src/host/workspace.ts";
import {
  openPacedGroup,
  pacePreparations,
} from "../../packages/dispatcher/src/host/write-pace.ts";

const MIB = 1024 * 1024;
const RATE = 20;
const WRITTEN = 20;
/** Two writers of one second each, less what may be written ahead. With a rate
 * of its own, each would end after one second. */
const TOGETHER_MS = 1_500;
const write = (file: string) => [
  "-c",
  `i=0; while [ $i -lt ${WRITTEN} ]; do head -c ${MIB} /dev/zero; i=$((i+1)); sleep 0.01; done > "${file}"`,
];
const unitGroup = () => {
  const own = readFileSync("/proc/self/cgroup", "utf8").trim().slice(3);
  return join("/sys/fs/cgroup", dirname(own));
};
const groups = () =>
  readdirSync(unitGroup()).filter((name) => name.startsWith("prepare-"));

function open() {
  const group = openPacedGroup();
  assert(group, "a unit has a group for each preparation");
  return group;
}

async function timed(run: () => Promise<unknown>) {
  const started = performance.now();
  await run();
  return performance.now() - started;
}

/** Two preparations at once share one rate, and each writes all it has. */
async function shared(scratch: string) {
  const files = ["one", "two"].map((name) => join(scratch, name));
  const ms = await timed(() =>
    Promise.all(
      files.map(async (file) => {
        using group = open();
        const child = Bun.spawn(group.within("/bin/sh", write(file)));
        assert.equal(await child.exited, 0);
      }),
    ),
  );
  for (const file of files) assert.equal(statSync(file).size, WRITTEN * MIB);
  assert(ms >= TOGETHER_MS, `both wrote within ${ms} ms`);
}

/** A program that is stopped for its rate can still be ended at once. */
async function ended(scratch: string) {
  using group = open();
  const child = Bun.spawn(
    group.within("/bin/sh", [
      "-c",
      `exec cat /dev/zero > "${join(scratch, "endless")}"`,
    ]),
  );
  await Bun.sleep(300);
  const ms = await timed(async () => {
    child.kill("SIGKILL");
    await child.exited;
  });
  assert(ms < 900, `it ended after ${ms} ms`);
}

/** The dispatcher is killed while a program is stopped for its rate. systemd
 * starts it again, and the next one finds neither the program nor its group. */
async function restarted(scratch: string) {
  const died = join(scratch, "died");
  if (existsSync(died)) {
    const writer = readFileSync(died, "utf8");
    assert(!existsSync(`/proc/${writer}`), "the stopped program is gone");
    assert.deepEqual(groups(), [], "its group is gone");
    using _next = open();
    return;
  }
  using group = open();
  const child = Bun.spawn(
    group.within("/bin/sh", [
      "-c",
      `exec head -c ${200 * MIB} /dev/zero > "${join(scratch, "long")}"`,
    ]),
  );
  const freeze = join(unitGroup(), "prepare-1", "cgroup.freeze");
  while (readFileSync(freeze, "utf8").trim() !== "1") await Bun.sleep(1);
  // Nothing of this process runs between that look and its end.
  writeFileSync(died, `${child.pid}`);
  process.kill(process.pid, "SIGKILL");
}

/** A repository whose setup writes, and a Git that notes the group it runs in:
 * a checkout this small ends before anyone could time it. */
function repository(scratch: string) {
  const git = requireUnshimmedGit("/usr/bin:/bin");
  const clone = join(scratch, "clone");
  mkdirSync(join(clone, ".config"), { recursive: true });
  const [, command] = write("filled");
  writeFileSync(
    join(clone, ".config/jig.yaml"),
    `workspace:\n  setup:\n    - ${JSON.stringify(command)}\n`,
  );
  const inClone = (...args: string[]) => {
    const { exitCode, stdout } = Bun.spawnSync([git, "-C", clone, ...args]);
    assert.equal(exitCode, 0, args.join(" "));
    return stdout.toString().trim();
  };
  inClone("init", "-q");
  inClone("add", ".");
  const who = ["-c", "user.name=Jig", "-c", "user.email=jig@example"];
  inClone(...who, "commit", "-q", "-m", "base");
  const sha = inClone("rev-parse", "HEAD");
  const calls = join(scratch, "calls");
  const noted = join(scratch, "git");
  writeFileSync(
    noted,
    `#!/bin/sh\necho "$(cat /proc/self/cgroup) $*" >> "${calls}"\nexec "${git}" "$@"\n`,
    { mode: 0o700 },
  );
  /** The groups in which it checked something out. */
  const checkouts = () =>
    readFileSync(calls, "utf8")
      .split("\n")
      .filter((call) => call.includes(" worktree add "))
      .map((call) => call.split(" ")[0]);
  return { noted, clone, sha, checkouts };
}

/** The short checkout that only reads routing is held back too. */
async function routing(scratch: string) {
  const { noted, clone, sha, checkouts } = repository(scratch);
  const attempt = attemptWorkspace(noted, clone, join(scratch, "routed"), []);
  await attempt.checkout(sha, new AbortController().signal);
  assert.match(checkouts().join(), /^[^,]*\/prepare-1$/, "it is in a group");
}

/** The checkout and the setup commands of an attempt are held back. */
async function workspace(scratch: string) {
  const { noted, clone, sha, checkouts } = repository(scratch);
  const root = join(scratch, "attempt");
  const attempt = attemptWorkspace(noted, clone, root, []);
  let checkedOutAt = 0;
  await attempt.create({ sha, base: sha }, new AbortController().signal, () => {
    checkedOutAt = performance.now();
  });
  const ms = performance.now() - checkedOutAt;
  assert.match(checkouts().join(), /^[^,]*\/prepare-1$/, "it is in a group");
  const filled = statSync(join(root, WORKSPACE, "filled"));
  assert.equal(filled.size, WRITTEN * MIB);
  assert(ms >= TOGETHER_MS / 2, `the setup took ${ms} ms`);
}

const PROBES = { shared, ended, restarted, routing, workspace };
const [, , name = "", given] = process.argv;
// The kernel counts no write to a file system in memory, as the folder for
// temporary files may be. The home folder is on a disk, and private.
const scratch = given ?? mkdtempSync(join(homedir(), ".jig-write-pace-test-"));
const logged: string[] = [];
const log = (event: string, details: object) =>
  logged.push(`${event} ${JSON.stringify(details)}`);
try {
  limitAgents(undefined, log);
  logged.length = 0;
  pacePreparations(RATE, log);
  await PROBES[name as keyof typeof PROBES](scratch);
  assert.deepEqual(logged, []);
  assert.deepEqual(groups(), [], "no group is left");
  console.log(`${name}: held`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
