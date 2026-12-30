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
/** Which files of a sweep to fail: all files of the case, the log alone, or the
 * synchronous copy alone. */
export type Target = "all" | "log" | "copy";

export interface PlaceRange {
  readonly from: number;
  readonly to: number;
}

/** Partition `1..total` into `parts` contiguous, non-empty slices and return
 * 1-based slice `part`. Throws when arguments are invalid or a part would sweep
 * nothing. */
export function sweepRange(
  total: number,
  part: number,
  parts: number,
): PlaceRange {
  if (
    !Number.isInteger(total) ||
    !Number.isInteger(part) ||
    !Number.isInteger(parts) ||
    parts < 1 ||
    part < 1 ||
    part > parts
  )
    throw new FixtureRequestError(
      `invalid sweep part ${part}/${parts} for ${total} places`,
    );
  if (total < parts)
    throw new FixtureRequestError(
      `sweep has ${total} places, fewer than ${parts} parts`,
    );
  const from = Math.floor(((part - 1) * total) / parts) + 1;
  const to = Math.floor((part * total) / parts);
  if (from > to)
    throw new FixtureRequestError(
      `empty sweep part ${part}/${parts} for ${total} places`,
    );
  return { from, to };
}

/** Parse 1-based `part` and `parts` CLI arguments. */
export function parseSweepPart(
  partArg: string | undefined,
  partsArg: string | undefined,
): { readonly part: number; readonly parts: number } {
  const part = Number(partArg);
  const parts = Number(partsArg);
  if (
    !Number.isInteger(part) ||
    !Number.isInteger(parts) ||
    parts < 1 ||
    part < 1 ||
    part > parts
  )
    throw new FixtureRequestError(
      `invalid sweep part arguments: ${String(partArg)}/${String(partsArg)}`,
    );
  return { part, parts };
}

/** Resolve which file prefixes a sweep covers and validate split target arguments. */
function targetFiles(
  failing: Failing,
  beside: Beside,
  target: Target,
  parts: number,
): readonly string[] {
  if (target !== "all" && target !== "log" && target !== "copy")
    throw new FixtureRequestError(`unknown target: ${String(target)}`);
  const read = beside === "nothing" ? ["log"] : ["log", "copy"];
  const allFiles = failing === "flush" ? [""] : read;
  if (target === "all") {
    if (parts > 1 && allFiles.length > 1)
      throw new FixtureRequestError(
        "splitting a multi-file sweep requires naming one file",
      );
    return allFiles;
  }
  if (!allFiles.includes(target))
    throw new FixtureRequestError(
      `target ${target} is not in ${allFiles.join(",")}`,
    );
  return [target];
}

export interface FailedCall {
  /** Why this start was refused, or nothing when it served. */
  readonly refused: string | undefined;
  /** Why the next start was refused or lacked a change, if it did. */
  readonly next: string | undefined;
  /** Why two starts in a row were refused while that read and all later ones
   * fail, where that was tried. */
  readonly always?: readonly (string | undefined)[];
}

export interface SweptRange extends PlaceRange {
  readonly file: string;
  readonly calls: number;
}

export interface FailedSweep {
  readonly swept: readonly SweptRange[];
  readonly starts: readonly FailedCall[];
}

async function sweep(
  failing: Failing,
  beside: Beside,
  target: Target,
  part: number,
  parts: number,
  root: string,
  disk: string,
) {
  const files = targetFiles(failing, beside, target, parts);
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

  // Bring the Hub to the state the skipped log sweep leaves before copy.
  async function advanceBeforeCopy() {
    await prepare();
    const { calls: logCalls } = await startWith("log", 0);
    const rounds = logCalls < 20 ? logCalls : (logCalls % 20) + 1;
    if (logCalls >= 20) await renew();
    for (let round = 0; round < rounds; round += 1) {
      await prepare();
      await change();
    }
  }

  await renew();
  if (target === "copy" && !damaged) await advanceBeforeCopy();
  const swept: SweptRange[] = [];
  const starts: FailedCall[] = [];
  for (const file of files) {
    await prepare();
    const { calls } = await startWith(file, 0);
    const { from, to } = sweepRange(calls, part, parts);
    swept.push({ file, calls, from, to });
    for (let at = from; at <= to; at += 1) {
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
  const outcome: FailedSweep = { swept, starts };
  console.log(JSON.stringify(outcome));
}

if (import.meta.main) {
  const [failing, beside, target, partArg, partsArg, root = "", disk = ""] =
    process.argv.slice(2);
  const { part, parts } = parseSweepPart(partArg, partsArg);
  await sweep(
    failing as Failing,
    beside as Beside,
    target as Target,
    part,
    parts,
    root,
    disk,
  );
}
