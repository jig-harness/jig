/**
 * A module of jobs for the change wait tests: `bump` moves a pull request's
 * head through the worker's own storage, so the bump it commits must reach
 * the serve process as the worker's `moved` message.
 */
import { ok } from "../../../shared/outcome.ts";
import { repositoryPartition } from "../../core/partitions.ts";
import type { HubPorts } from "../../core/ports.ts";
import type { JobHandler } from "../../core/scheduling.ts";
import { writeWorld } from "../../core/world-operations.ts";

/** The partition the `bump` job bumps a target in. */
export const BUMP_PARTITION = repositoryPartition("acme/widgets");

export const JOB_NAMES: readonly string[] = ["bump"];

export function jobHandlers(ports: HubPorts): ReadonlyMap<string, JobHandler> {
  return new Map<string, JobHandler>([
    [
      "bump",
      async (context) => {
        const now = ports.clock.now();
        const written = await ports.storage.run(
          context,
          BUMP_PARTITION,
          writeWorld,
          {
            writes: [
              {
                target: "pull:1",
                kind: "pull",
                facts: [{ fact: "head", value: `h${now}`, version: now }],
              },
            ],
            now,
            read: null,
            applied: [],
          },
        );
        return written.ok ? ok(undefined) : written;
      },
    ],
  ]);
}
