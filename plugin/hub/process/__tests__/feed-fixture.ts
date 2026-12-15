/** A hub store with enrolled hosts and their reports, for the source feed's tests. */
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import { loadIdentity } from "../../core/host-enrollment.ts";
import {
  approveJoin,
  openJoin,
  redeemJoin,
} from "../../core/host-operations.ts";
import { DIRECTORY_PARTITION } from "../../core/partitions.ts";
import { runUnit } from "../../core/unit.ts";
import type { createStorage } from "../../storage/storage.ts";

/** The Jig release every enrolled host of the fixture runs. */
export const HOST_VERSION = "0.397.1";

/** Enrols `host` for `repositories`, as an approved join does. */
export async function enrollHost(
  storage: ReturnType<typeof createStorage>,
  host: string,
  name: string,
  repositories: string[],
  now: number,
) {
  const ports = { ...fakePorts(), storage, clock: { now: () => now } };
  const code = `AB${host.slice(0, 6).toUpperCase()}`
    .replace(/[^A-Z2-9]/g, "A")
    .slice(0, 8);
  await runUnit(
    ports,
    { name: "test:enroll", timeoutMs: 5_000 },
    async (ctx) => {
      const id = await loadIdentity(storage, ctx);
      if (!id.ok) return id;
      const req = {
        name,
        user: "runner",
        machineId: `m-${host}`,
        version: HOST_VERSION,
        releaseAt: now,
        publicKey: `pk-${host}`,
        repositories,
        queues: [],
      };
      const opened = await storage.run(ctx, DIRECTORY_PARTITION, openJoin, {
        code,
        pollHash: `poll-${host}`,
        address: "127.0.0.1",
        request: req,
        expiresAt: now + 600_000,
      });
      if (!opened.ok) return opened;
      const grantToken = `grant-${host}`;
      const approved = await storage.run(
        ctx,
        DIRECTORY_PARTITION,
        approveJoin,
        {
          code,
          now,
          actor: "admin",
          grant: grantToken,
          refused: false,
          scope: { repositories, queues: [] },
          fingerprint: id.value.fingerprint,
        },
      );
      if (!approved.ok) return approved;
      return storage.run(ctx, DIRECTORY_PARTITION, redeemJoin, {
        code,
        now,
        grant: grantToken,
        host,
        request: req,
        scope: { repositories, queues: [] },
        credentialHash: `cred-${host}`,
        watchHash: `watch-${host}`,
        expiresAt: now + 90 * 86_400_000,
      });
    },
  );
}
