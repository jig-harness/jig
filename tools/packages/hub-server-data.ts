import { createHmac } from "node:crypto";
import type {
  HostNonce,
  HubListener,
} from "../../packages/hub/src/server/types.ts";

export const INSTANCE_ID = "test-hub";
export const RECOVERY_EPOCH = 3;
export const INCARNATION = "test-boot";
export const CLOCK_MS = 1_765_900_000_000;
export const ORIGIN = "https://hub.example.test";
export const CSRF_TOKEN = "test-csrf-token";
export const FRONT_SECRET = "test-front-secret";
export const SESSION = "test-session";
export const BEARER = "test-bearer";
export const BUSY_RETRY_MS = 1_250;
export const RATE_RETRY_MS = 2_500;
export const MANIFEST_DIGEST = `sha256:${"a".repeat(64)}`;
export const JOIN_POLL_TOKEN = Buffer.from("test-join-poll-token").toString(
  "base64url",
);
const WEBHOOK_SECRET = "test-source-signing-secret";

export class HubFixtureError extends Error {
  override name = "HubFixtureError";
}

export function webhookSignature(bytes: Uint8Array): string {
  return `sha256=${createHmac("sha256", WEBHOOK_SECRET)
    .update(bytes)
    .digest("hex")}`;
}

export type RunningScenario = "both" | "front" | "quarantined";

export type UnsafeScenario =
  | "package-digest"
  | "manifest-digest"
  | "listener-bind"
  | "schema-version"
  | "recovery-position"
  | "recovery-epoch"
  | "quarantine-missing";

export type StartupScenario = RunningScenario | UnsafeScenario;

export type Statistics = {
  readonly dispatches: readonly { listener: HubListener; id: string }[];
  readonly decodes: Readonly<Record<string, number>>;
  readonly nonceRecords: readonly HostNonce[];
  readonly defects: readonly { traceId?: string; detail: string }[];
};

export type FixtureMessage =
  | {
      readonly type: "ready";
      readonly listeners: Readonly<Record<string, string>>;
      readonly bindAttempts: number;
      readonly hubPublicKey: string;
    }
  | { readonly type: "dispatch"; readonly id: string }
  | { readonly type: "request"; readonly id: string }
  | {
      readonly type: "cancelled";
      readonly id: string;
      readonly deadlineAtMs: number;
    }
  | { readonly type: "released" }
  | { readonly type: "clock-set"; readonly nowMs: number }
  | { readonly type: "statistics"; readonly statistics: Statistics };

/** A message as the Hub's process sent it, with that process's own clock. */
export interface SentMessage {
  readonly sentAtMs: number;
  readonly message: FixtureMessage;
}
