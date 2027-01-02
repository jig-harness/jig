/** Directory and health decisions used by the independent contract subject. */
import { createHash } from "node:crypto";
import type { Context, Decision, Row } from "./cutover-subject.ts";

function join(ctx: Context) {
  const joinId = createHash("sha256")
    .update(String(ctx.p.challenge))
    .digest("hex")
    .slice(0, 32);
  const pollToken = `fixture-${joinId}`;
  const expiresAtMs = ctx.now + 600_000;
  ctx.put("joins", "pending", {
    joinId,
    status: "pending",
    expiresAtMs,
    pollTokenDigest: digest(pollToken),
  });
  return ctx.reply("join.started", {
    joinId,
    pollToken,
    userCode: joinId.slice(0, 8).toUpperCase(),
    verificationUri: "https://hub.example/join",
    pollIntervalMs: ctx.count(3_000),
    expiresAtMs,
    challenge: ctx.p.challenge,
  });
}

function digest(value: unknown): string {
  return createHash("sha256").update(String(value)).digest("hex");
}

function poll(ctx: Context) {
  const join = ctx.row("joins", ctx.p.joinId);
  if (!ctx.scoped([join.pollTokenDigest], digest(ctx.p.pollToken)))
    return ctx.refuse(401, "unauthorized");
  const expired = Number(join.expiresAtMs) <= ctx.now;
  const status = expired ? "expired" : join.status;
  return ctx.reply("join.status", {
    joinId: ctx.p.joinId,
    status,
    challenge: ctx.p.challenge,
    ...(status === "approved"
      ? {
          joinGrantToken: join.joinGrantToken,
          redeemChallenge: join.redeemChallenge,
        }
      : {}),
  });
}

function redeem(ctx: Context) {
  const instance = ctx.row("instance", "hub");
  if (!ctx.scoped([instance.recoveryEpoch], ctx.caller.recoveryEpoch))
    return ctx.refuse(409, "stale-recovery-epoch");
  const grant = ctx.row("joinGrants", ctx.p.joinGrantToken);
  if (grant.consumed || Number(grant.expiresAtMs) <= ctx.now)
    return ctx.refuse(404, "not-found");
  // Cryptographic verification is outside the directory subject.
  return ctx.refuse(401, "signature-invalid");
}

function hello(ctx: Context) {
  if (
    !ctx.faults.has("grant") &&
    Array.isArray(ctx.host.retiredIncarnations) &&
    ctx.host.retiredIncarnations.includes(ctx.caller.incarnation)
  )
    return ctx.refuse(409, "incarnation-fenced");
  return ctx.refuse(426, "version-incompatible");
}

function refresh(ctx: Context) {
  if (!ctx.scoped([ctx.host.incarnation], ctx.caller.incarnation))
    return ctx.refuse(409, "incarnation-fenced");
  return ctx.refuse(403, "outside-scope");
}

function leave(ctx: Context) {
  const hostId = ctx.caller.hostId;
  const generation = ctx.caller.enrollmentGeneration;
  const key = `${String(hostId)}-${String(generation)}`;
  const prior = ctx.row("revocations", key);
  if (!ctx.faults.has("refusal") && prior.revokedAtMs !== undefined) {
    return ctx.reply("host.left", {
      hostId,
      revokedAtMs: prior.revokedAtMs,
      alreadyRevoked: true,
      releasedLeaseCount: 0,
    });
  }
  ctx.put("revocations", key, { revokedAtMs: ctx.now });
  return ctx.reply("host.left", {
    hostId,
    revokedAtMs: ctx.now,
    alreadyRevoked: false,
    releasedLeaseCount: 0,
  });
}

function policy(ctx: Context) {
  const owner = ctx.row("ownerLeases", ctx.p.ownerLeaseId);
  if (!ctx.scoped([owner.ownerGeneration], ctx.p.ownerGeneration))
    return ctx.refuse(409, "stale-generation");
  const { repo, policyDigest } = ctx.p;
  const prior = ctx.row("policies", repo);
  const changed = prior.policyDigest !== policyDigest;
  if (changed) ctx.put("policies", repo, ctx.p);
  return ctx.reply("policy.synced", {
    repo,
    policyDigest,
    changed,
    acceptedAtMs: ctx.now,
  });
}

function health(ctx: Context) {
  const instance = ctx.row("instance", "hub");
  const scope = ctx.caller.hostId ? ctx.host.repos : ctx.viewer.read;
  const visible = ctx
    .rows("breakers")
    .filter((hold) => ctx.scoped(scope, hold.repo));
  const holds = visible
    .slice(0, 64)
    .map(({ scopeId, cause, heldSinceAtMs, recovery }) => ({
      scopeId,
      cause,
      heldSinceAtMs,
      recovery,
    }));
  const complete = visible.length <= 64;
  const status = instance.quarantineActive
    ? "quarantine"
    : complete && holds.length === 0
      ? "ok"
      : "degraded";
  return ctx.reply(
    "health.status",
    {
      ...instance,
      status,
      hubCircuitBreakers: { complete, holds },
      serverTimeMs: ctx.now,
    },
    200,
    [],
    false,
  );
}

function issue(ctx: Context) {
  if (
    ctx.caller.via === "browser" &&
    !ctx.scoped(["human-cli", "human-mcp"], ctx.p.tokenClass)
  )
    return ctx.refuse(403, "outside-scope");
  return ctx.refuse(409, "recovery-paused");
}

function ownedToken(ctx: Context, verb: "refresh" | "revoke") {
  const token = ctx.row("tokens", ctx.p.tokenId);
  if (!token.viewerId || !ctx.scoped([token.viewerId], ctx.caller.viewerId))
    return ctx.refuse(404, "not-found");
  if (verb === "refresh") return ctx.refuse(409, "recovery-paused");
  const revokedAtMs = token.revokedAtMs ?? ctx.now;
  ctx.put("tokens", ctx.p.tokenId, { ...token, revokedAtMs });
  return ctx.reply("viewer.token.revoked", {
    tokenId: ctx.p.tokenId,
    revokedAtMs,
    alreadyRevoked: token.revokedAtMs !== null,
  });
}

function tokenMetadata(token: Row): Row {
  const {
    tokenId,
    tokenClass,
    capabilities,
    createdAtMs,
    expiresAtMs,
    revokedAtMs,
    clientCorrelationId,
    repositories,
  } = token;
  return {
    tokenId,
    tokenClass,
    capabilities,
    createdAtMs,
    expiresAtMs,
    revokedAtMs,
    ...(clientCorrelationId === undefined ? {} : { clientCorrelationId }),
    ...(repositories === undefined ? {} : { repositories }),
  };
}

function tokens(ctx: Context) {
  const items = ctx
    .rows("tokens")
    .filter((token) => ctx.scoped([token.viewerId], ctx.caller.viewerId))
    .map(tokenMetadata);
  return ctx.reply("viewer.token.list", {
    ...ctx.page(items, 0),
    serverTimeMs: ctx.now,
  });
}

export const identityRoutes: Readonly<Record<string, Decision>> = {
  "POST /v1/join": join,
  "POST /v1/join-status": poll,
  "POST /v1/join-redeem": redeem,
  "POST /v1/hello": hello,
  "POST /v1/refresh": refresh,
  "POST /v1/leave": leave,
  "POST /v1/policy/sync": policy,
  "GET /health": health,
  "POST /v1/health": health,
  "POST /feed/tokens/issue": issue,
  "POST /feed/tokens/refresh": (ctx) => ownedToken(ctx, "refresh"),
  "POST /feed/tokens/revoke": (ctx) => ownedToken(ctx, "revoke"),
  "POST /feed/tokens/list": tokens,
  "POST /feed/version": (ctx) =>
    ctx.reply("hub.version", {
      version: null,
      commit: null,
      uncommittedChanges: false,
    }),
};
