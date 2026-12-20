/** A local hub that leases the fixture repository's owner duties to this host. */
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { DRAIN_MS, LEASE_MS } from "../../hub/core/claim-operations.ts";
import {
  generateIdentity,
  openIdentity,
  randomToken,
} from "../../hub/core/host-crypto.ts";
import {
  NONCE_HEADER,
  OWNER_LEASES_CAPABILITY,
} from "../../hub/core/host-wire.ts";
import { writeHubCredentials } from "../../hub/host/credentials.ts";
import { currentMs } from "../../shared/time.ts";
import { SLUG, type World } from "./fixtures.ts";
import { dispatchState } from "./launch-fixtures.ts";

export interface EnrolledHub {
  /** How often the host said hello and renewed. */
  calls: { hello: number; renew: number };
  stop(): Promise<void>;
}

/** Enroll the fixture's host on a hub that names it the owner, with a whole lease on every answer. */
export async function enrollOwner(w: World): Promise<EnrolledHub> {
  expectSpawnExit(
    Bun.spawnSync(
      ["git", "-C", w.repo, "config", "remote.origin.gh-resolved", SLUG],
      { env: w.env },
    ),
    0,
  );
  const identity = await openIdentity(await generateIdentity());
  const host = "a".repeat(32);
  const calls = { hello: 0, renew: 0 };
  const hub = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/v1/hello") calls.hello += 1;
      if (path === "/v1/renew") calls.renew += 1;
      const at = currentMs();
      const reply = await identity.signAnswer(
        request.headers.get(NONCE_HEADER) ?? "",
        {
          status: 200,
          headers: {},
          body: JSON.stringify({
            knownIncarnation: true,
            acknowledgement: 0,
            repositories: [SLUG],
            capabilities: [OWNER_LEASES_CAPABILITY],
            ownerAt: at,
            ownerLeases: [
              {
                repository: SLUG,
                owner: host,
                leaseUntil: at + LEASE_MS,
                drainMs: DRAIN_MS,
                status: "leased",
              },
            ],
          }),
        },
      );
      return new Response(reply.body, {
        status: reply.status,
        headers: reply.headers,
      });
    },
  });
  const written = writeHubCredentials(
    {
      host,
      credential: randomToken(),
      watchCredential: randomToken(),
      url: hub.url.origin,
      fingerprint: identity.fingerprint,
      expiresAt: currentMs() + LEASE_MS,
    },
    join(dispatchState(w), "hub", "credentials.json"),
  );
  if (!written.ok) throw new Error(written.failure.reason);
  return { calls, stop: () => hub.stop(true) };
}
