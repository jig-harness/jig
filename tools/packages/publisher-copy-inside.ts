// Scope: what publisher-copy.test.ts runs on a file system of a few megabytes
// that is really full. The publisher prepares and commits in a copy there, with
// so much room left, and again when there is room.
import { strict as assert } from "node:assert";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statfsSync,
  writeSync,
} from "node:fs";
import { diskRefusal } from "../../packages/dispatcher/src/disk-refusal.ts";
import { gitRepository } from "../../packages/dispatcher/src/publisher/git.ts";

export interface Tried {
  readonly room: number;
  /** `waits`, `done`, or what else came of it. */
  readonly full: string;
  readonly later: string;
}

const MOST_BYTES = 64 << 20;
const PATCH =
  "diff --git a/new b/new\nnew file mode 100644\n--- /dev/null\n+++ b/new\n@@ -0,0 +1 @@\n+work\n";

if (import.meta.main) {
  // The mount point of the small file system, a repository to fetch from and its
  // commit, whether the copy is there before the disk is full, and the bytes to
  // leave free, one try for each.
  const [place = "", remote = "", baseSha = "", known, ...amounts] =
    process.argv.slice(2);
  const room = amounts.map(Number);
  const isKnown = known === "known";
  const mounted = readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .some((line) => line.split(" ")[4] === place);
  const { blocks, bsize } = statfsSync(place);
  // Nothing is filled that is not the small mount.
  assert(mounted && blocks * bsize <= MOST_BYTES, `${place} is no small mount`);

  const fill = `${place}/fill`;
  const free = () => {
    const { bfree, bsize } = statfsSync(place);
    return bfree * bsize;
  };
  const empty = () => rmSync(fill, { force: true });
  const fillBut = (left: number) => {
    empty();
    const file = openSync(fill, "w");
    const block = Buffer.alloc(4_096, 1);
    try {
      while (free() > left) writeSync(file, block);
    } catch (error) {
      if (!diskRefusal(error)) throw error;
    } finally {
      closeSync(file);
    }
  };
  const directory = `${place}/repositories/copy`;
  const copy = gitRepository(
    directory,
    "o/r",
    {
      committer: { name: "Jig", email: "jig@example.test" },
      forge: { git: `file://${remote}` },
    } as Parameters<typeof gitRepository>[2],
    () => "token",
  );
  let seconds = 0;
  const work = async () => {
    seconds += 1;
    try {
      await copy.prepare("main", baseSha);
      await copy.commit({
        baseSha,
        title: `The work ${seconds}`,
        seconds,
        patch: Buffer.from(PATCH.replace("+work", `+work ${seconds}`)),
      });
      return "done";
    } catch (error) {
      if (diskRefusal(error)) return "waits";
      return `${(error as Error).name}: ${(error as Error).message}`;
    }
  };
  const tried: Tried[] = [];
  mkdirSync(`${place}/repositories`);
  for (const left of room) {
    if (!isKnown) rmSync(directory, { recursive: true, force: true });
    else if (seconds === 0) assert.equal(await work(), "done");
    fillBut(left);
    const full = await work();
    empty();
    tried.push({ room: left, full, later: await work() });
  }
  console.log(JSON.stringify(tried));
}
