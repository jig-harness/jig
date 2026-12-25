import { expect, test } from "bun:test";
import { endRun, type RunCommits } from "../recovery-store.ts";

const failed = new Error("The disk failed");

/** A run whose last commit stands at once and is flushed when told. */
function lastCommit() {
  const flushed = Promise.withResolvers<number>();
  const run: Pick<RunCommits, "commitServing"> = {
    commitServing(committed) {
      committed?.(7);
      return flushed.promise;
    },
  };
  return { run, flushed };
}

/** Whether `promise` still waits once everything that is due has run. */
async function waits(promise: Promise<unknown>) {
  const pending = Symbol("pending");
  const settled = promise.then(
    () => undefined,
    () => undefined,
  );
  await new Promise(setImmediate);
  return (await Promise.race([settled, pending])) === pending;
}

test("a run ends once its last commit and the record of it are on the disk", async () => {
  const { run, flushed } = lastCommit();
  const recorded = Promise.withResolvers<string>();
  const ended = endRun(run, (commits) => {
    expect(commits).toBe(7);
    return recorded.promise;
  });
  flushed.resolve(7);
  expect(await waits(ended)).toBe(true);
  recorded.resolve("recorded");
  expect(await ended).toBe("recorded");
});

test("a record that fails does not end the run while the commit is flushed", async () => {
  const { run, flushed } = lastCommit();
  const ended = endRun(run, () => Promise.reject(failed));
  expect(await waits(ended)).toBe(true);
  flushed.resolve(7);
  await expect(ended).rejects.toBe(failed);
});

test("a commit that fails does not end the run while its record is flushed", async () => {
  const { run, flushed } = lastCommit();
  const recorded = Promise.withResolvers<void>();
  const ended = endRun(run, () => recorded.promise);
  flushed.reject(failed);
  expect(await waits(ended)).toBe(true);
  recorded.resolve();
  await expect(ended).rejects.toBe(failed);
});

test("a commit that left nothing ends the run without a record", async () => {
  const run = { commitServing: () => Promise.reject(failed) };
  const ended = endRun(run, () => Promise.resolve("recorded"));
  await expect(ended).rejects.toBe(failed);
});
