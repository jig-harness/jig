/**
 * Which changes a study is drawn from: the first-parent commits of a range,
 * read from the object store alone, as `history.ts` reads a change. Branches,
 * settings, grafts and replacements of the repository decide nothing.
 */
import { failed, ok, type Outcome } from "../../../plugin/shared/outcome.ts";
import { isoFromMs } from "../../../plugin/shared/time.ts";
import { borrowGit, COMMIT_ID } from "../history.ts";
import type { Study } from "./study-file.ts";

/** Where a repository's objects are, and what it is called. */
export interface Source {
  gitDir: string;
  repository: string;
}

/** One commit beside its first parent. */
export interface Change {
  head: string;
  base: string;
  /** When it was committed, an ISO instant. */
  at: string;
}

const LISTED = /^(\d+) ([0-9a-f]+)(?: ([0-9a-f]+))?(?: [0-9a-f ]+)?$/;

/** What `git rev-list` answers to `args` over the source: each commit with its time and first parent. */
async function listed(
  source: Source,
  id: string,
  args: string[],
): Promise<Outcome<(Change | null)[], "range">> {
  if (!COMMIT_ID.test(id))
    return failed("range", `${id} is not a full lower-case commit identifier`);
  const borrowed = await borrowGit({ ...source, id });
  if (!borrowed.ok)
    return failed("range", borrowed.failure.reason, borrowed.failure);
  const { git, close } = borrowed.value;
  try {
    const got = await git([
      "rev-list",
      "--timestamp",
      "--parents",
      ...args,
      id,
    ]);
    if (!got.ok || got.value.more)
      return failed(
        "range",
        `${source.repository}: the commits up to ${id} could not be listed`,
        got.ok ? undefined : got.failure,
      );
    const lines = Buffer.from(got.value.bytes).toString("latin1").split("\n");
    return ok(lines.filter(Boolean).map(changeIn));
  } finally {
    close();
  }
}

/** The change a listed line states; `null` for a commit without a parent. */
function changeIn(line: string): Change | null {
  const [, seconds, head, base] = LISTED.exec(line) ?? [];
  return head === undefined || base === undefined
    ? null
    : { head, base, at: isoFromMs(Number(seconds) * 1_000) };
}

/**
 * The changes of `range`, oldest first. They must be exactly `count` commits,
 * each the first parent of the next, from the child of `base` to `end`. A
 * range that says otherwise is another sample than the one that was declared.
 */
export async function firstParentChanges(
  source: Source,
  { end, base, count }: Study["range"],
): Promise<Outcome<Change[], "range">> {
  const read = await listed(source, end, [
    "--first-parent",
    `--max-count=${count}`,
  ]);
  if (!read.ok) return read;
  const changes = read.value.filter((change) => change !== null);
  const whole =
    changes.length === count &&
    changes.at(-1)?.base === base &&
    changes.slice(1).every(({ head }, newer) => changes[newer]?.base === head);
  return whole
    ? ok(changes.reverse())
    : failed(
        "range",
        `${source.repository}: the range is not ${count} first-parent commits from ${base} to ${end}`,
      );
}

/** The commit `id` beside its first parent, wherever in the object store it is. */
export async function changeAt(
  source: Source,
  id: string,
): Promise<Outcome<Change, "range">> {
  const read = await listed(source, id, ["--no-walk"]);
  if (!read.ok) return read;
  const [change = null] = read.value;
  return change === null
    ? failed("range", `${source.repository}: ${id} has no parent`)
    : ok(change);
}
