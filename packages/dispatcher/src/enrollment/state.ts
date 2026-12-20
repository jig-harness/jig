// Scope: what a host keeps of its enrollment: one private file per hub
// instance, replaced whole. It holds the signing key, so only this account may
// read it, and nothing of it is ever printed.
import { homedir } from "node:os";
import { join } from "node:path";
import { EnrollmentFailure } from "@jig/protocol/enrollment-failure";
import {
  type Enrollment,
  readEnrollmentFile,
} from "@jig/protocol/enrollment-file";
import { removePrivate, writePrivate } from "../private-file.ts";

export const defaultStateDirectory = () =>
  join(homedir(), ".jig", "dispatcher");

export function openEnrollmentState(directory: string, instanceId: string) {
  const path = join(directory, `${instanceId}.json`);

  const read = () => readEnrollmentFile(path, instanceId);

  function write(enrollment: Enrollment): Enrollment {
    writePrivate(path, JSON.stringify(enrollment));
    return enrollment;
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
    remove: () => removePrivate(path),
  };
}

export type EnrollmentState = ReturnType<typeof openEnrollmentState>;
