// Scope: start and verify private, bounded filesystems for tests of real ENOSPC.
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, statfsSync } from "node:fs";

const MOST_BYTES = 64 << 20;

/** Run a program with a file system of its own at `place`, which goes with it. */
export function onSmallDisk(
  place: string,
  bytes: number,
  command: readonly string[],
  ...more: readonly string[]
) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    [
      ...["bwrap", "--dev-bind", "/", "/"],
      ...["--size", String(bytes), "--tmpfs", place, ...more, ...command],
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
}

export function hasSmallDisks(place: string, bytes: number): boolean {
  if (!Bun.which("bwrap")) return false;
  mkdirSync(place);
  return onSmallDisk(place, bytes, ["true"]).exitCode === 0;
}
/** Prove that the mount stands and is small before filling anything. */
export function requireSmallMount(place: string) {
  const mounted = readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .some((line) => line.split(" ")[4] === place);
  const { blocks, bsize } = statfsSync(place);
  assert(mounted && blocks * bsize <= MOST_BYTES, `${place} is no small mount`);
}
