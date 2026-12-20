// Scope: how an enrolled poller reaches its one Hub: signed with the credential
// in the host's enrollment file, answered under the key that file pins.
import { createPrivateKey } from "node:crypto";
import { EnrollmentFailure } from "@jig/protocol/enrollment-failure";
import { readEnrollmentFile } from "@jig/protocol/enrollment-file";
import { createHubClient, type HostClock } from "@jig/protocol/hub-client";
import type { IntakeTransport } from "./intake.ts";

export interface HubTransportOptions {
  /** The file the enrollment commands wrote when this host joined. */
  readonly enrollmentFile: string;
  readonly now?: () => number;
}

const notEnrolled = (reason: string) =>
  new EnrollmentFailure("not-enrolled", reason);

/**
 * Send with the enrolled credential. The file is read for each request, so a
 * rotated key or a new incarnation is used at once. The body is sent as it was
 * saved, and only the signature around it is new.
 */
export function createHubTransport({
  enrollmentFile,
  now = () => Temporal.Now.instant().epochMilliseconds,
}: HubTransportOptions): IntakeTransport {
  const clock: Pick<HostClock, "now"> = { now };
  let knownEpoch = 0;
  return async ({ path, body }, signal) => {
    const enrollment = readEnrollmentFile(enrollmentFile);
    if (!enrollment) throw notEnrolled("This host has not joined a hub");
    if (enrollment.role !== "integration")
      throw notEnrolled("This host did not join as an integration");
    if (enrollment.leaving) throw notEnrolled("This host asked to leave");
    const { credentialId, incarnation, authorityGeneration } = enrollment;
    const client = createHubClient(
      enrollment,
      clock,
      Math.max(knownEpoch, enrollment.recoveryEpoch),
    );
    const reply = await client.exchange(
      path,
      body,
      {
        credentialId,
        incarnation,
        authorityGeneration,
        key: createPrivateKey(enrollment.privateKey),
      },
      signal,
    );
    knownEpoch = client.epoch();
    return reply.body;
  };
}
