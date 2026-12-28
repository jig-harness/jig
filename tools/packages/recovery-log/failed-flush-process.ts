// Starts a used Hub while one flush of its files fails, each flush in turn, and
// then once more on a disk that works. It runs with `full-disk.c` loaded and
// prints what each start said.
import { dlopen } from "bun:ffi";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FixtureRequestError } from "./fixture.ts";
import { nextStart, VIEWERS } from "./lost-flush-hub.ts";

/** What the log has beside it: nothing, its synchronous copy, or a copy that
 * misses the log's last change. */
export type Beside = "nothing" | "copy" | "older-copy";
export interface FailedFlush {
  /** Why this start was refused, or nothing when it served. */
  readonly refused: string | undefined;
  /** Why the next start was refused or lacked a change, if it did. */
  readonly next: string | undefined;
}

async function sweep(beside: Beside, root: string, disk: string) {
  const { symbols } = dlopen(disk, {
    fail_flush: { args: ["cstring", "i32"], returns: "void" },
    disk_calls: { args: [], returns: "i32" },
  });
  const directory = join(root, beside);
  mkdirSync(directory, { mode: 0o700 });
  const fail = (at: number) =>
    symbols.fail_flush(Buffer.from(`${directory}\0`), at);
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
  /** One start that meets the error, and how many flushes it made. */
  async function startWith(at: number) {
    if (beside === "older-copy") await change(false);
    logged.length = 0;
    fail(at);
    const refused = await refusalOf(async () => {
      await using _ = await (await hub()).start();
    });
    const flushes = symbols.disk_calls();
    fail(0);
    return { flushes, refused, next: await refusalOf(() => change()) };
  }

  await (await hub()).provision();
  await change();
  const { flushes } = await startWith(0);
  const starts: FailedFlush[] = [];
  for (let at = 1; at <= flushes; at += 1) {
    const { refused, next } = await startWith(at);
    starts.push({ refused, next });
  }
  console.log(JSON.stringify(starts));
}

if (import.meta.main) {
  const [beside, root = "", disk = ""] = process.argv.slice(2);
  await sweep(beside as Beside, root, disk);
}
