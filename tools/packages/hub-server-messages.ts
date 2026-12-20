import { expect } from "bun:test";
import { INSTANCE_ID, RECOVERY_EPOCH } from "./hub-server-data.ts";
import type { installHub } from "./hub-server-install.ts";
import {
  sendRequest,
  signedRequest,
  verifyHubReply,
  type WireReply,
} from "./hub-server-wire.ts";

type Installation = Awaited<ReturnType<typeof installHub>>;
type Hub = Awaited<ReturnType<Installation["start"]>>;

export const message = (id: string, kind: string, payload: object) => ({
  id,
  kind,
  v: 1,
  payload,
});
export const renewMessage = (id: string) =>
  message(id, "lease.renew", {
    leases: [{ leaseId: "f".repeat(32), workId: "test-work", attempt: 1 }],
  });

/** Sign a JSON document as the enrolled host. */
export function hostMessage(
  { hostKey }: Pick<Installation, "hostKey">,
  path: string,
  document: unknown,
  context?: Parameters<typeof signedRequest>[3],
) {
  return signedRequest(hostKey, path, JSON.stringify(document), context);
}

interface WireResult {
  kind: string;
  v: number;
  replyTo?: string;
  meta?: { retryMs?: number; traceId?: string };
  payload: { code?: string; [name: string]: unknown };
}

export function result(reply: WireReply): WireResult {
  const parsed: unknown = JSON.parse(reply.bytes.toString("utf8"));
  return parsed as WireResult;
}

export function refusal(reply: WireReply, status: number, code: string): void {
  expect(reply.status, `HTTP status for ${code}`).toBe(status);
  expect(result(reply)).toMatchObject({
    kind: "error",
    v: 1,
    payload: { code },
  });
}

export async function fetchEpoch(hub: Hub): Promise<ReturnType<typeof result>> {
  const challenge = Buffer.from("test-epoch-challenge").toString("base64url");
  const reply = await sendRequest(hub.address("host"), {
    path: "/v1/epoch",
    body: JSON.stringify(message("epoch", "epoch.fetch", { challenge })),
  });
  verifyHubReply(reply, hub.hubKey, challenge, "epoch.current");
  expect(reply.status).toBe(200);
  const epoch = result(reply);
  expect(epoch.payload).toMatchObject({
    instanceId: INSTANCE_ID,
    recoveryEpoch: RECOVERY_EPOCH,
    challenge,
  });
  return epoch;
}
