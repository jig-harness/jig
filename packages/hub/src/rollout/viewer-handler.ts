// Scope: `POST /feed/rollout/status` viewer handler for Fleet Health and CLI.
// Authorizes every installation row and derived total against the caller's
// current fleetScope BEFORE redaction.
import { randomUUID } from "node:crypto";
import { ROLLOUT_STATUS_REQUEST_SHAPE } from "@jig/protocol/rolling-upgrade-viewer";
import type { IdentityContext } from "../identity/context.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubHandlers } from "../server/types.ts";
import { projectRolloutStatus } from "./status.ts";

export function rolloutViewerHandlers(
  context: Pick<IdentityContext, "hub" | "instance" | "now">,
): Required<Pick<HubHandlers, "feed" | "auth">> {
  const { hub, instance, now } = context;

  const serveStatus: HubHandler = (request) => {
    const { access } = sessionOf(request);
    if (
      !access.capabilities.includes("health.read") &&
      !access.capabilities.includes("fleet.read")
    ) {
      throw new RequestRefusal("outside-scope");
    }
    const parsed = ROLLOUT_STATUS_REQUEST_SHAPE(
      request.message,
      "rollout.status",
    );
    if (!parsed.ok) throw new RequestRefusal("invalid-request");
    const status = projectRolloutStatus(
      hub,
      {
        principalId: access.principalId,
        fleetScope: access.fleetScope,
        visibleHostIds: access.visibleHostIds,
      },
      {
        nowMs: now(),
        ...(parsed.value.payload.installationId !== undefined
          ? { installationId: parsed.value.payload.installationId }
          : {}),
        currentManifestDigest: instance.manifestDigest.startsWith("sha256:")
          ? instance.manifestDigest
          : `sha256:${instance.manifestDigest}`,
      },
    );
    return {
      status: 200,
      message: {
        kind: "rollout.status",
        v: 1,
        id: randomUUID(),
        replyTo: parsed.value.id,
        payload: {
          grantRevision: access.grantRevision,
          grantExpiresAtMs: access.grantExpiresAtMs,
          scopeDigest: access.scopeDigest,
          serverTimeMs: now(),
          status,
        },
      },
    };
  };

  return {
    feed: { "rollout.status": serveStatus },
    auth: { "rollout.status": serveStatus },
  };
}
