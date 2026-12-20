// Scope: host client for rolling-upgrade exchanges (`host.hello` v2,
// `rollout.switch-permission`, `rollout.switch-outcome`) using the enrolled
// host's Ed25519 signing identity and pinned Hub reply verification.
import { randomUUID } from "node:crypto";
import type { Enrollment } from "@jig/protocol/enrollment-file";
import { createHubClient, type HostClock } from "@jig/protocol/hub-client";
import type { ComponentInventoryState } from "@jig/protocol/rolling-upgrade";
import {
  HOST_HELLO_V2_PATH,
  HOST_HELLO_V2_REPLY_SHAPE,
  type HostHelloV2Reply,
  SWITCH_OUTCOME_PATH,
  SWITCH_OUTCOME_REPLY_SHAPE,
  type SwitchOutcomeReply,
  SWITCH_PERMISSION_PATH,
  SWITCH_PERMISSION_REPLY_SHAPE,
  type SwitchPermissionReply,
} from "@jig/protocol/rolling-upgrade-host";
import { signer } from "./lifecycle.ts";

export interface HostRollingExchange {
  helloV2(input: {
    readonly platform: string;
    readonly packageDigest: string;
    readonly activeManifestDigest: string;
    readonly activeComponents: readonly ComponentInventoryState[];
    readonly stagedManifestDigest?: string;
    readonly stagedComponents?: readonly ComponentInventoryState[];
    readonly capabilities?: readonly string[];
    readonly ownerEligible?: boolean;
    readonly previousIncarnation?: string;
    readonly rolloutGeneration?: number;
    readonly transitionId?: string;
    readonly currentStep?: string;
    readonly outstandingJobs: number;
    readonly drainingJobs: number;
    readonly draining: boolean;
    readonly revocationCheckedAtMs?: number;
    readonly schemaVersion?: number;
  }): Promise<
    | { readonly ok: true; readonly reply: HostHelloV2Reply }
    | {
        readonly ok: false;
        readonly status: number;
        readonly code: string;
        readonly reason: string;
      }
  >;

  requestSwitchPermission(input: {
    readonly reservationId: string;
    readonly expectedRolloutGeneration: number;
    readonly transitionId: string;
    readonly fromStep: string;
    readonly toStep: string;
    readonly expectedLocalPinDigest: string;
    readonly drainingComplete: boolean;
    readonly activeJobs: number;
  }): Promise<
    | { readonly ok: true; readonly reply: SwitchPermissionReply }
    | {
        readonly ok: false;
        readonly status: number;
        readonly code: string;
        readonly reason: string;
      }
  >;

  reportSwitchOutcome(input: {
    readonly permissionId: string;
    readonly reservationId: string;
    readonly outcome:
      | "switched"
      | "aborted"
      | "reconciled-unchanged"
      | "failed";
    readonly activeManifestDigest: string;
    readonly activeComponents: readonly ComponentInventoryState[];
    readonly ready: boolean;
    readonly reason?: string;
  }): Promise<
    | { readonly ok: true; readonly reply: SwitchOutcomeReply }
    | {
        readonly ok: false;
        readonly status: number;
        readonly code: string;
        readonly reason: string;
      }
  >;
}

function errorFrom(
  body: unknown,
  status: number,
): {
  readonly ok: false;
  readonly status: number;
  readonly code: string;
  readonly reason: string;
} {
  const payload =
    typeof body === "object" && body !== null && "payload" in body
      ? (body as { payload?: { code?: unknown; reason?: unknown } }).payload
      : undefined;
  return {
    ok: false,
    status,
    code: typeof payload?.code === "string" ? payload.code : "unknown-error",
    reason:
      typeof payload?.reason === "string"
        ? payload.reason
        : `Hub refused request with HTTP ${status}.`,
  };
}

/** Creates a rolling-upgrade exchange client bound to an enrolled host. */
export function createHostRollingExchange(
  readEnrollment: () => Enrollment,
  clock: Pick<HostClock, "now">,
): HostRollingExchange {
  async function exchange(
    path: string,
    message: unknown,
  ): Promise<
    | { readonly ok: true; readonly body: unknown }
    | {
        readonly ok: false;
        readonly status: number;
        readonly code: string;
        readonly reason: string;
      }
  > {
    const enrollment = readEnrollment();
    const client = createHubClient(enrollment, clock, enrollment.recoveryEpoch);
    const raw = await client.exchange(
      path,
      JSON.stringify(message),
      signer(enrollment),
    );
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "kind" in parsed &&
      parsed.kind === "error"
    ) {
      return errorFrom(parsed, 400);
    }
    return { ok: true, body: parsed };
  }

  return {
    async helloV2(input) {
      const enrollment = readEnrollment();
      const id = randomUUID();
      const request = {
        kind: "host.hello",
        v: 2,
        id,
        payload: {
          hostMode: enrollment.role,
          platform: input.platform,
          packageDigest: input.packageDigest,
          activeManifestDigest: input.activeManifestDigest,
          activeComponents: input.activeComponents,
          protocolVersions: [1, 2],
          capabilities: input.capabilities ?? [],
          ownerEligible: input.ownerEligible ?? false,
          outstandingJobs: input.outstandingJobs,
          drainingJobs: input.drainingJobs,
          draining: input.draining,
          ...(input.previousIncarnation
            ? { previousIncarnation: input.previousIncarnation }
            : {}),
          ...(input.stagedManifestDigest
            ? { stagedManifestDigest: input.stagedManifestDigest }
            : {}),
          ...(input.stagedComponents
            ? { stagedComponents: input.stagedComponents }
            : {}),
          ...(input.rolloutGeneration !== undefined
            ? { rolloutGeneration: input.rolloutGeneration }
            : {}),
          ...(input.transitionId ? { transitionId: input.transitionId } : {}),
          ...(input.currentStep ? { currentStep: input.currentStep } : {}),
          ...(input.revocationCheckedAtMs !== undefined
            ? { revocationCheckedAtMs: input.revocationCheckedAtMs }
            : {}),
          ...(input.schemaVersion !== undefined
            ? { schemaVersion: input.schemaVersion }
            : {}),
        },
      };
      const result = await exchange(HOST_HELLO_V2_PATH, request);
      if (!result.ok) return result;
      const parsed = HOST_HELLO_V2_REPLY_SHAPE(result.body, "host.hello");
      if (!parsed.ok || parsed.value.replyTo !== id) {
        return {
          ok: false,
          status: 500,
          code: "invalid-reply",
          reason: "Hub returned a malformed host.hello v2 reply.",
        };
      }
      return { ok: true, reply: parsed.value };
    },

    async requestSwitchPermission(input) {
      const id = randomUUID();
      const request = {
        kind: "rollout.switch-permission",
        v: 1,
        id,
        payload: input,
      };
      const result = await exchange(SWITCH_PERMISSION_PATH, request);
      if (!result.ok) return result;
      const parsed = SWITCH_PERMISSION_REPLY_SHAPE(
        result.body,
        "rollout.switch-permission",
      );
      if (!parsed.ok || parsed.value.replyTo !== id) {
        return {
          ok: false,
          status: 500,
          code: "invalid-reply",
          reason: "Hub returned a malformed rollout.switch-permission reply.",
        };
      }
      return { ok: true, reply: parsed.value };
    },

    async reportSwitchOutcome(input) {
      const id = randomUUID();
      const request = {
        kind: "rollout.switch-outcome",
        v: 1,
        id,
        payload: input,
      };
      const result = await exchange(SWITCH_OUTCOME_PATH, request);
      if (!result.ok) return result;
      const parsed = SWITCH_OUTCOME_REPLY_SHAPE(
        result.body,
        "rollout.switch-outcome",
      );
      if (!parsed.ok || parsed.value.replyTo !== id) {
        return {
          ok: false,
          status: 500,
          code: "invalid-reply",
          reason: "Hub returned a malformed rollout.switch-outcome reply.",
        };
      }
      return { ok: true, reply: parsed.value };
    },
  };
}
