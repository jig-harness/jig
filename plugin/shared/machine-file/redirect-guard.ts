/**
 * Which harness and protocol combinations have a redirect-guarded request
 * path Jig enforces per launch (the per-launch forwarder, `provider-forwarder.ts`).
 * A provider account whose route has none is refused when the machine file
 * is read.
 */
import { CODEX_NAME } from "../agent-harness/codex.ts";
import type { Harness, ProviderProtocol } from "./provider-environment.ts";

/** How a launch directs its harness to the per-launch loopback forwarder. */
export type RedirectGuardMode = "env" | "codex-config";

type GuardSupportCheck = (
  harness: Harness,
  protocol?: ProviderProtocol,
) => boolean;

let guardSupportOverride: GuardSupportCheck | null = null;

/** Test seam to exercise unguarded harness/protocol combinations; returns a restore function. */
export function setRedirectGuardSupport(
  override: GuardSupportCheck | null,
): () => void {
  const before = guardSupportOverride;
  guardSupportOverride = override;
  return () => {
    guardSupportOverride = before;
  };
}

const PROTOCOL_GUARD_MODE: Readonly<
  Record<ProviderProtocol, { harness: Harness; mode: RedirectGuardMode }>
> = {
  "anthropic-messages": { harness: "claude-code", mode: "env" },
  "openai-responses": { harness: CODEX_NAME, mode: "codex-config" },
};

const BUILTIN_GUARD_MODE: Readonly<Record<Harness, RedirectGuardMode | null>> =
  {
    "claude-code": "env",
    opencode: "env",
    [CODEX_NAME]: null,
  };

/** How Jig routes `(harness, protocol)` through the per-launch forwarder, or `null` when that route has no HTTP redirect-guarded path. */
export function redirectGuardMode(
  harness: Harness,
  protocol?: ProviderProtocol,
): RedirectGuardMode | null {
  if (guardSupportOverride !== null && !guardSupportOverride(harness, protocol))
    return null;
  if (protocol === undefined) return BUILTIN_GUARD_MODE[harness] ?? null;
  const entry = PROTOCOL_GUARD_MODE[protocol];
  return entry?.harness === harness ? entry.mode : null;
}

/** Whether `(harness, protocol)` has a redirect-guarded request path Jig enforces per launch. */
export function hasRedirectGuard(
  harness: Harness,
  protocol?: ProviderProtocol,
): boolean {
  return redirectGuardMode(harness, protocol) !== null;
}
