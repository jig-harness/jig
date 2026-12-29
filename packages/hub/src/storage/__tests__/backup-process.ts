// Writes a backup in its own process and waits at a step of its copy, or while
// it is checked, until it is killed.
import { writeSync } from "node:fs";
import { writeBackup } from "../backup.ts";
import type { ListenerStorageConfig } from "../connection.ts";
import { disk } from "../disk-flush.ts";

/** It prints a line once it stands at the point. */
export const backUpUntil = (
  config: ListenerStorageConfig,
  target: string,
  point: number,
) =>
  Bun.spawn(
    [
      process.execPath,
      import.meta.path,
      JSON.stringify(config),
      target,
      String(point),
    ],
    { stdout: "pipe", stderr: "inherit" },
  );

function wait() {
  writeSync(1, "there\n");
  Bun.sleepSync(60_000);
}

if (import.meta.main) {
  const [config = "", target = "", point] = process.argv.slice(2);
  let step = 0;
  disk.free = () => {
    step += 1;
    if (step === Number(point)) wait();
    return Number.MAX_SAFE_INTEGER;
  };
  await writeBackup(JSON.parse(config), target, async () => wait());
}
