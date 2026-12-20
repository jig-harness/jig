// Scope: what a host keeps of its enrollment: one private file per hub
// instance, replaced whole. It holds the signing key, so only this account may
// read it, and nothing of it is ever printed.
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { EnrollmentFailure } from "@jig/protocol/enrollment-failure";
import {
  type Enrollment,
  readEnrollmentFile,
} from "@jig/protocol/enrollment-file";

export const defaultStateDirectory = () =>
  join(homedir(), ".jig", "dispatcher");

export function openEnrollmentState(directory: string, instanceId: string) {
  const path = join(directory, `${instanceId}.json`);

  const read = () => readEnrollmentFile(path, instanceId);

  function write(enrollment: Enrollment): Enrollment {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const next = `${path}.next`;
    rmSync(next, { force: true });
    const file = openSync(next, "wx", 0o600);
    try {
      writeFileSync(file, JSON.stringify(enrollment));
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(next, path);
    syncDirectory();
    return enrollment;
  }

  function syncDirectory() {
    const folder = openSync(directory, "r");
    try {
      fsyncSync(folder);
    } finally {
      closeSync(folder);
    }
  }

  return {
    read,
    write,
    /** The enrollment of a host that has not asked to leave. */
    current(): Enrollment {
      const enrollment = read();
      if (!enrollment)
        throw new EnrollmentFailure(
          "not-enrolled",
          "This host has not joined that hub",
        );
      if (enrollment.leaving)
        throw new EnrollmentFailure(
          "leaving",
          "This host asked to leave. Run leave again to finish",
        );
      return enrollment;
    },
    remove() {
      rmSync(path, { force: true });
      syncDirectory();
    },
  };
}

export type EnrollmentState = ReturnType<typeof openEnrollmentState>;
