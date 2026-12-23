// Scope: a host enrolled through the Hub's storage and administration, for the
// tests that need an enrolled host and do not test the join itself.
import { join } from "node:path";
import {
  exportKey,
  freshKeys,
  type JoinRequest,
} from "../../packages/dispatcher/src/enrollment/join.ts";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import { secretHash } from "../../packages/hub/src/identity/context.ts";
import { hostPartition } from "../../packages/hub/src/storage/records.ts";
import type { Enrollment } from "../../packages/protocol/src/enrollment-file.ts";
import { keyFingerprint } from "../../packages/protocol/src/host-proof.ts";
import {
  randomId,
  randomToken,
} from "../../packages/protocol/src/hub-client.ts";
import {
  request,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";

/** Enroll a host directly through Hub storage so test setup does not race
 * the HTTP challenge lane's 2 s real-time deadline on a loaded runner. */
export async function enrollHostDirect(
  scratch: Scratch,
  hub: TestHub,
  asked: JoinRequest = request,
): Promise<Enrollment> {
  const keys = freshKeys();
  const fingerprints = {
    keyFingerprint: keyFingerprint(keys.publicKey),
    encryptionKeyFingerprint: keyFingerprint(keys.encryptionPublicKey),
  };
  const started = await hub.hub.startJoin({
    joinId: randomId(),
    pollTokenHash: secretHash(randomToken()),
    userCode: "ABCDEFGH",
    role: asked.role,
    hostKind: asked.hostKind,
    totalSlots: asked.totalSlots,
    label: asked.label,
    requestedScope: asked.scope,
    publicKey: keys.publicKey,
    encryptionPublicKey: keys.encryptionPublicKey,
    ...fingerprints,
    challenge: randomToken(),
  });
  if (!started.ok)
    throw new HubFixtureError(`startJoin refused: ${started.code}`);
  const approval = await hub.admin.approve({
    userCode: started.join.userCode,
    ...fingerprints,
    ownerEligible: true,
    actor: "operator",
  });
  const { hostId } = approval;
  if (!hostId) throw new HubFixtureError("join approval returned no hostId");
  const part = await hub.hub.addPartition(hostPartition(hostId));
  if (!part.ok) throw new HubFixtureError(`addPartition refused: ${part.code}`);
  const incarnation = randomId();
  const credentialId = randomId();
  const credentialSecret = randomToken();
  const redeemed = await hub.hub.redeemJoin({
    joinId: started.join.joinId,
    boot: incarnation,
    credentialId,
    credentialHash: secretHash(credentialSecret),
  });
  if (!redeemed.ok)
    throw new HubFixtureError(`redeemJoin refused: ${redeemed.code}`);
  const propagated = await hub.hub.propagateGrant(hostId);
  if (!propagated.ok)
    throw new HubFixtureError(`propagateGrant refused: ${propagated.code}`);
  const state = openEnrollmentState(
    join(scratch.directory, "host"),
    hub.pin.instanceId,
  );
  return state.write({
    version: 1,
    hubUrl: hub.pin.hubUrl,
    instanceId: hub.pin.instanceId,
    hubKeyFingerprint: hub.pin.hubKeyFingerprint,
    recoveryEpoch: hub.hub.fence.recoveryEpoch,
    hostId,
    role: asked.role,
    credentialId,
    credentialSecret,
    privateKey: exportKey(keys.signing),
    incarnation,
    authorityGeneration: 1,
    grantRevision: redeemed.enrollment.grantRevision,
    grantExpiresAtMs: redeemed.enrollment.grantExpiresAtMs,
    scope: redeemed.enrollment.scope,
  });
}
