/**
 * The freshness bound a host's read holds each pull request's copy to: the
 * active bound for one the world view holds active (a `drive` label, or a
 * drive a host reported recently), the background bound for an idle one, and
 * the active details read only for an active one or one with no confirmed
 * copy yet.
 */
import { expect, test } from "bun:test";
import { ok } from "../../../shared/outcome.ts";
import { repositoryPartition } from "../../core/partitions.ts";
import type { UnitContext } from "../../core/unit.ts";
import { hostWorldReader } from "../../core/world-host-read.ts";
import { takeDueRead, writeWorld } from "../../core/world-operations.ts";
import {
  fixture,
  host,
  observing,
  REPO,
  TARGET,
  upstream,
} from "./world-host-read-fixture.ts";

const MINUTE = 60_000;

/** Write open pull requests `pulls`, confirmed by a read at `confirmedAt`, carrying the `drive` label when `drive`. */
async function savePulls(
  ports: ReturnType<typeof fixture>["ports"],
  context: UnitContext,
  pulls: readonly number[],
  confirmedAt: number,
  drive: boolean,
) {
  const saved = await ports.storage.run(
    context,
    repositoryPartition(REPO),
    writeWorld,
    {
      writes: pulls.map((pull) => ({
        target: `pull:${pull}`,
        kind: "pull" as const,
        open: { value: true, version: confirmedAt },
        driveLabel: { value: drive, version: confirmedAt },
        facts: [{ fact: "draft", value: false, version: confirmedAt }],
      })),
      read: { at: confirmedAt, swept: false },
      now: confirmedAt,
      applied: [],
    },
  );
  expect(saved.ok).toBe(true);
}

test("a host's idle pulls inside the background bound and active pulls inside the active bound come from the copy, with no read-through and no mark", async () => {
  const { ports, context, close } = fixture();
  try {
    const now = ports.clock.now();
    const idle = Array.from({ length: 40 }, (_, index) => index + 1);
    const active = [41, 42];
    await savePulls(ports, context, idle, now - 30 * MINUTE, false);
    await savePulls(ports, context, active, now - 5 * MINUTE, true);
    const { observed, events } = observing(ports);
    let calls = 0;
    const read = hostWorldReader(
      observed,
      upstream(async () => {
        calls++;
        return ok({ writes: [], notModified: true });
      }),
    );
    const answer = await read(context, host("a"), {
      targets: [...idle, ...active].map((pull) => ({ ...TARGET, pull })),
      notOlderThan: now - 75 * MINUTE,
      activeNotOlderThan: now - 10 * MINUTE,
    });
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    const body = JSON.parse(answer.value.body);
    expect(calls).toBe(0);
    expect(body.failures).toBeUndefined();
    expect(body.targets).toHaveLength(42);
    expect(
      body.targets.map((copy: { active: boolean }) => copy.active),
    ).toEqual([...idle.map(() => false), ...active.map(() => true)]);
    expect(
      events.filter((event) => event.name === "hub.world.read-through-late"),
    ).toEqual([]);
    expect(
      await ports.storage.run(context, repositoryPartition(REPO), takeDueRead, {
        now: now + 60 * MINUTE,
      }),
    ).toEqual(ok(null));
  } finally {
    close();
  }
});

test("a host's active pull outside the active bound is refreshed with its active details", async () => {
  const { ports, context, close } = fixture();
  try {
    const now = ports.clock.now();
    await savePulls(ports, context, [1], now - 15 * MINUTE, true);
    let calls = 0;
    let active: boolean | undefined;
    const read = hostWorldReader(
      ports,
      upstream(async (_unit, request) => {
        calls++;
        active = request.active;
        return ok({ writes: [], notModified: true });
      }),
    );
    const answer = await read(context, host("a"), {
      targets: [TARGET],
      notOlderThan: now - 75 * MINUTE,
      activeNotOlderThan: now - 10 * MINUTE,
    });
    expect(calls).toBe(1);
    expect(active).toBe(true);
    expect(answer.ok && JSON.parse(answer.value.body).failures).toBeUndefined();
  } finally {
    close();
  }
});

test("a host's idle pull outside the background bound is refreshed without the active details", async () => {
  const { ports, context, close } = fixture();
  try {
    const now = ports.clock.now();
    await savePulls(ports, context, [1], now - 80 * MINUTE, false);
    let calls = 0;
    let active: boolean | undefined;
    const read = hostWorldReader(
      ports,
      upstream(async (_unit, request) => {
        calls++;
        active = request.active;
        return ok({ writes: [], notModified: true });
      }),
    );
    await read(context, host("a"), {
      targets: [TARGET],
      notOlderThan: now - 75 * MINUTE,
      activeNotOlderThan: now - 10 * MINUTE,
    });
    expect(calls).toBe(1);
    expect(active).toBe(false);
  } finally {
    close();
  }
});

test("a host reads a pull with no copy yet with the active details, since it may be active", async () => {
  const { ports, context, close } = fixture();
  try {
    const now = ports.clock.now();
    let active: boolean | undefined;
    const read = hostWorldReader(
      ports,
      upstream(async (_unit, request) => {
        active = request.active;
        return ok({ writes: [], notModified: true });
      }),
    );
    await read(context, host("a"), {
      targets: [TARGET],
      notOlderThan: now - 75 * MINUTE,
      activeNotOlderThan: now - 10 * MINUTE,
    });
    expect(active).toBe(true);
  } finally {
    close();
  }
});

test("a host reads a pull a repository inventory discovered, which no read has confirmed, with the active details", async () => {
  const { ports, context, close } = fixture();
  try {
    const now = ports.clock.now();
    const discovered = await ports.storage.run(
      context,
      repositoryPartition(REPO),
      writeWorld,
      {
        writes: [
          {
            target: "pull:1",
            kind: "pull" as const,
            open: { value: true, version: now },
            facts: [{ fact: "draft", value: false, version: now }],
          },
        ],
        read: null,
        now,
        applied: [],
      },
    );
    expect(discovered.ok).toBe(true);
    let active: boolean | undefined;
    const read = hostWorldReader(
      ports,
      upstream(async (_unit, request) => {
        active = request.active;
        return ok({ writes: [], notModified: true });
      }),
    );
    await read(context, host("a"), {
      targets: [TARGET],
      notOlderThan: now - 75 * MINUTE,
      activeNotOlderThan: now - 10 * MINUTE,
    });
    expect(active).toBe(true);
  } finally {
    close();
  }
});
