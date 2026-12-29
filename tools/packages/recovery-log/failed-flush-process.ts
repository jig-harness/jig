// Starts a used Hub while one flush of its files, or one read of its log or the
// copy, fails, each one in turn, and then once more on a disk that works. It
// runs with `full-disk.c` loaded and prints what each start said.
import { dlopen } from "bun:ffi";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FixtureRequestError } from "./fixture.ts";
import { nextStart, VIEWERS } from "./lost-flush-hub.ts";

/** What the log has beside it: nothing, its synchronous copy, or a copy that
 * misses the log's last change. */
export type Beside = "nothing" | "copy" | "older-copy";
/** What fails: a flush of any file, or a read of the log or its copy. The last
 * two fail a read while the note of one file is wrong, which is real damage. */
export type Failing = "flush" | "read" | "read-bad-log" | "read-bad-copy";
export interface FailedCall {
  /** Why this start was refused, or nothing when it served. */
  readonly refused: string | undefined;
  /** Why the next start was refused or lacked a change, if it did. */
  readonly next: string | undefined;
  /** Why two starts in a row were refused while that read and all later ones
   * fail, where that was tried. */
  readonly always?: readonly (string | undefined)[];
}

async function sweep(
  failing: Failing,
  beside: Beside,
  root: string,
  disk: string,
) {
  const { symbols } = dlopen(disk, {
    fail_flush: { args: ["cstring", "i32"], returns: "void" },
    fail_read: { args: ["cstring", "i32", "i32"], returns: "void" },
    disk_calls: { args: [], returns: "i32" },
  });
  let directory = "";
  const fail = (file: string, at: number, stays = false) => {
    const path = Buffer.from(`${join(directory, file)}\0`);
    if (failing === "flush") symbols.fail_flush(path, at);
    else symbols.fail_read(path, at, Number(stays));
  };
  const logged: unknown[] = [];
  const hub = (copied = beside !== "nothing") =>
    nextStart(directory, copied, (line) => logged.push(line));
  let granted = 0;
  async function change(copied?: boolean) {
    await using started = await (await hub(copied)).start();
    const found = started.revision(VIEWERS[0]);
    if (found !== granted)
      throw new FixtureRequestError(`${found}, not ${granted}`);
    granted = await started.grant(VIEWERS[0]);
  }
  const refusalOf = (step: () => Promise<unknown>) =>
    step().then(
      () => undefined,
      (error) => `${error} ${JSON.stringify(logged)}`,
    );
  async function start() {
    logged.length = 0;
    return refusalOf(async () => {
      await using _ = await (await hub()).start();
    });
  }
  /** One start that meets the error, and how many calls it made. */
  async function startWith(file: string, at: number) {
    fail(file, at);
    const refused = await start();
    const calls = symbols.disk_calls();
    fail(file, 0);
    return { calls, refused };
  }
  /** Two starts on a disk that refuses that read and goes on refusing. */
  async function startsWhile(file: string, at: number) {
    fail(file, at, true);
    const always = [await start(), await start()];
    fail(file, 0);
    return always;
  }
  const damaged = /^read-bad-(.*)$/.exec(failing)?.[1];
  async function prepare() {
    if (!damaged && beside === "older-copy") await change(false);
  }

  /** A new Hub, whose short log each start reads quickly. */
  async function renew() {
    directory = mkdtempSync(join(root, `${failing}-${beside}-`));
    granted = 0;
    await (await hub()).provision();
    await change();
    if (!damaged) return;
    if (beside === "older-copy") await change(false);
    writeFileSync(
      join(directory, `${damaged}.sqlite-note`),
      "changed by another\n",
    );
  }

  await renew();
  const starts: FailedCall[] = [];
  const read = beside === "nothing" ? ["log"] : ["log", "copy"];
  for (const file of failing === "flush" ? [""] : read) {
    await prepare();
    const { calls } = await startWith(file, 0);
    for (let at = 1; at <= calls; at += 1) {
      if (at % 20 === 0) await renew();
      await prepare();
      const { refused } = await startWith(file, at);
      // A few places are enough to see that such a start is refused too.
      const always =
        failing === "flush" || at % 8 !== 1
          ? {}
          : { always: await startsWhile(file, at) };
      const next = await refusalOf(() => change());
      starts.push({ refused, next, ...always });
    }
  }
  console.log(JSON.stringify(starts));
}

if (import.meta.main) {
  const [failing, beside, root = "", disk = ""] = process.argv.slice(2);
  await sweep(failing as Failing, beside as Beside, root, disk);
}
