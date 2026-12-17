/**
 * Says that a run of a study is under way, so that its packet is not graded
 * while pairs are still being added to it, and that nobody runs it twice at
 * once. The file names the process: one that has died says nothing.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  decodeIdentity,
  encodeIdentity,
  isAliveSync,
  ownIdentity,
} from "../../../plugin/shared/liveness.ts";
import { failed, ok, type Outcome } from "../../../plugin/shared/outcome.ts";
import type { StoreCode } from "../store/store.ts";
import { GRADES_FILE } from "./files.ts";
import { readOwn, type SealedStudy, writeOwn } from "./seal.ts";

const MARKER = "running.json";

/** Refuses while another process runs the study. One that cannot be judged is taken to live. */
export function notRunning(
  directory: string,
): Outcome<void, "running" | "damaged"> {
  const read = readOwn<{ owner: string }>(directory, MARKER);
  if (!read.ok) return read;
  const owner = decodeIdentity(read.value?.owner);
  if (owner === null) return ok(undefined);
  const verdict = isAliveSync(owner);
  return verdict.ok && verdict.value.state === "dead"
    ? ok(undefined)
    : failed(
        "running",
        `the study is being run by process ${owner.pid}${verdict.ok ? "" : `, as far as can be told: ${verdict.failure.reason}. Remove ${join(directory, MARKER)} if it is not`}`,
      );
}

/** Refuses a study that has its grades: they are about one packet, and an attempt more would make another. */
export function notGraded(
  directory: string,
): Outcome<void, "graded" | "damaged"> {
  const graded = readOwn(directory, GRADES_FILE);
  if (!graded.ok) return graded;
  return graded.value === null
    ? ok(undefined)
    : failed("graded", "the study is graded, so it takes no more attempts");
}

type RunningCode = StoreCode | "running" | "graded" | "damaged";

/** Take the study's marker under the store's lock, so no run starts beside the work. */
function marked(
  { store, directory }: Pick<SealedStudy, "store" | "directory">,
  graded: boolean,
): Outcome<void, RunningCode> {
  return store.exclusively((): Outcome<void, RunningCode> => {
    if (graded) {
      const open = notGraded(directory);
      if (!open.ok) return open;
    }
    const free = notRunning(directory);
    if (!free.ok) return free;
    return writeOwn(directory, MARKER, {
      owner: encodeIdentity(ownIdentity()),
    });
  });
}

/** Do `work` as the one run of the study, which nobody has graded. */
export async function asTheRun<T, C extends string>(
  study: Pick<SealedStudy, "store" | "directory">,
  work: () => Promise<Outcome<T, C>>,
): Promise<Outcome<T, C | RunningCode>> {
  const taken = marked(study, true);
  if (!taken.ok) return taken;
  try {
    return await work();
  } finally {
    rmSync(join(study.directory, MARKER), { force: true });
  }
}

/** Do `work` as the one process changing the study's attempts, so no run starts beside it. */
export function asTheErase<T, C extends string>(
  study: Pick<SealedStudy, "store" | "directory">,
  work: () => Outcome<T, C>,
): Outcome<T, C | RunningCode> {
  const taken = marked(study, false);
  if (!taken.ok) return taken;
  try {
    return work();
  } finally {
    rmSync(join(study.directory, MARKER), { force: true });
  }
}
