// Scope: what an enrolled dispatcher says in a rolling upgrade: a hello that
// names its packages, and the request for one switch. A Hub that has no release
// key configured refuses both, as one that never heard of them.
import {
  type InstalledPackages,
  isHelloV2Request,
  isSwitchRequest,
} from "@jig/protocol/rolling-upgrade-host";
import type { IdentityContext } from "../identity/context.ts";
import { enrolledCaller, hostHello } from "../identity/hosts.ts";
import { reply } from "../identity/joins.ts";
import { accepted } from "../identity/refusals.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import type { RolloutTrust } from "../storage/rollout-files.ts";

export interface RolloutOptions {
  readonly trust: RolloutTrust;
  /** This Hub's own package, as it measured it. */
  readonly hubDigest: string;
  /** The dispatcher packages that the configuration names. */
  readonly compatible: ReadonlySet<string>;
}

const RETRY_MS = 5_000;

export function rolloutHostHandlers(
  context: IdentityContext,
  rollout: RolloutOptions | undefined,
): Record<"host.hello.v2" | "rollout.switch", HubHandler> {
  const { hub, now, random } = context;

  return {
    async "host.hello.v2"(request) {
      const { message } = request;
      if (!rollout) throw new RequestRefusal("version-incompatible");
      if (!isHelloV2Request(message))
        throw new RequestRefusal("invalid-request");
      const { installed, ...payload } = message.payload;
      const { compatible } = rollout;
      // Refused before the hello replaces the process that serves now.
      if (
        payload.packageDigest !== installed.dispatcher ||
        !hub.knowsDispatcher({ installed, compatible })
      )
        throw new RequestRefusal("version-incompatible");
      const hello = await hostHello(context, request, payload, installed);
      const { hostId, incarnation } = hello;
      const report = await hub.reportPackages({
        hostId,
        boot: incarnation,
        installed: installed satisfies InstalledPackages,
        compatible,
      });
      // The rollout ended in between. Asked again, the host is told so before
      // anything changes, and then says version 1.
      if (!report.ok && report.code === "combination-refused")
        throw new RequestRefusal("hub-busy", RETRY_MS);
      const { standing } = accepted(report);
      const answer = reply(context, message, "host.hello", {
        ...hello,
        rollout: standing,
      });
      return { ...answer, message: { ...answer.message, v: 2 } };
    },

    async "rollout.switch"(request) {
      const { message } = request;
      if (!rollout) throw new RequestRefusal("not-found");
      if (!isSwitchRequest(message))
        throw new RequestRefusal("invalid-request");
      const { credentialId, incarnation } = enrolledCaller(request);
      const found = hub.findCredential(credentialId);
      if (!found?.live) throw new RequestRefusal("credential-revoked");
      const { reservationId, generation } = message.payload;
      const result = await hub.permitSwitch({
        hostId: found.enrollment.hostId,
        boot: incarnation,
        reservationId,
        generation,
        permissionId: random(16).toString("hex"),
        trust: rollout.trust,
      });
      if (!result.ok && "reason" in result)
        // Work that is still open ends by itself, so the host asks again.
        throw "retry" in result
          ? new RequestRefusal("hub-busy", RETRY_MS, undefined, result.reason)
          : new RequestRefusal(
              "stale-revision",
              undefined,
              undefined,
              result.reason,
            );
      const { permission } = accepted(result);
      return reply(context, message, "rollout.switch", {
        ...permission,
        serverTimeMs: now(),
      });
    },
  };
}
