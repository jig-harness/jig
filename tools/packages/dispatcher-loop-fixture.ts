// Scope: run the real dispatcher loop with an in-process Hub and an explicit
// clock so tests can order feed replies and sample requests without wall time.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  HostConfig,
  Runner,
} from "../../packages/dispatcher/src/host/config.ts";
import { diskWaits } from "../../packages/dispatcher/src/host/disk-waits.ts";
import type { LoopPorts } from "../../packages/dispatcher/src/host/loop.ts";
import { openSlots } from "../../packages/dispatcher/src/host/slot.ts";

export type StatusPayload = Parameters<LoopPorts["hub"]["status"]>[0];
export type FeedEvents = Awaited<
  ReturnType<LoopPorts["hub"]["feed"]>
>["events"];

/** A disk that takes every write, for what a loop's part is given of it. */
export const openDisk = () =>
  diskWaits(
    () => undefined,
    () => undefined,
    new AbortController().signal,
  );

/** `body` runs for a reading of the limits, and not when the host greets. */
export function writeLimitsHarness(
  directory: string,
  name: string,
  body: string,
): HostConfig["harness"] {
  const program = join(directory, `${name}.sh`);
  writeFileSync(program, `#!/bin/sh\n[ "$1" != stdio ] || exit 1\n${body}\n`, {
    mode: 0o700,
  });
  return {
    program,
    manifestDigest: `sha256:${"a".repeat(64)}`,
    packageDigest: `sha256:${"b".repeat(64)}`,
  };
}

export function makeLoopConfig(
  dir: string,
  instance: string,
  harness: HostConfig["harness"],
  runners: readonly Runner[],
): HostConfig {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return {
    instance,
    state: dir,
    harness,
    repositories: {},
    registries: {},
    runners,
    limit: 2,
    git: "/usr/bin/git",
    gh: "/usr/bin/gh",
    attempts: join(dir, "attempts"),
    unpublished: join(dir, "unpublished"),
    publisherFile: join(dir, "publisher.json"),
    pauseFile: join(dir, "paused"),
    isPaused: () => false,
  };
}

export function makeLoopHarness(
  config: HostConfig,
  clock: {
    now(): number;
    sleep(ms: number, signal?: AbortSignal): Promise<void>;
  },
) {
  const statuses: StatusPayload[] = [];
  let polls = 0;
  let wakeFeed: ((events?: FeedEvents) => void) | undefined;
  const ports: LoopPorts = {
    config,
    clock,
    log: () => undefined,
    slots: openSlots(
      join(config.state, `${config.instance}.slots`),
      join(config.state, `${config.instance}.slot.json`),
    ),
    ownIssues: async () => new Set(),
    finish: async () => undefined,
    takeOver: async () => undefined,
    hub: {
      feed: async (_cursor: string | null, signal: AbortSignal) => {
        polls += 1;
        const events = await new Promise<FeedEvents>((resolve) => {
          const done = (events: FeedEvents = []) => {
            signal.removeEventListener("abort", aborted);
            wakeFeed = undefined;
            resolve(events);
          };
          const aborted = () => done();
          if (signal.aborted) {
            aborted();
            return;
          }
          wakeFeed = done;
          signal.addEventListener("abort", aborted, { once: true });
        });
        return { cursor: "c1", events };
      },
      status: async (payload: StatusPayload) => {
        statuses.push(payload);
      },
      decline: async () => true,
    } as unknown as LoopPorts["hub"],
  };
  return {
    ports,
    statuses,
    polls: () => polls,
    tickFeed: (events?: FeedEvents) => wakeFeed?.(events),
  };
}
