/**
 * A drive pass's `read` under the host's watch credential
 * (`core/world-host-read.ts`): pull requests only, read through to the forge
 * within the passes' own allowance, never the host's, and counted apart from
 * the host's own reads.
 */
import { expect, test } from "bun:test";
import { ok } from "../../../shared/outcome.ts";
import type { Authorized } from "../../core/host-operations.ts";
import { repositoryPartition } from "../../core/partitions.ts";
import type { UnitContext } from "../../core/unit.ts";
import { hostWorldReader } from "../../core/world-host-read.ts";
import { writeWorld } from "../../core/world-operations.ts";
import {
  fixture,
  host,
  REPO,
  TARGET,
  upstream,
} from "./world-host-read-fixtures.ts";

/** The host's watch credential, as a drive pass on it presents it. */
const pass = (id: string): Authorized => ({ ...host(id), kind: "watch" });

/** Open pull requests 1 to `count`, each confirmed by a read before `at`. */
async function staleCopies(
  ports: ReturnType<typeof fixture>["ports"],
  context: UnitContext,
  count: number,
) {
  const at = ports.clock.now();
  const saved = await ports.storage.run(
    context,
    repositoryPartition(REPO),
    writeWorld,
    {
      writes: Array.from({ length: count }, (_, index) => ({
        target: `pull:${index + 1}`,
        kind: "pull" as const,
        facts: [],
      })),
      read: { at: at - 1, swept: false },
      now: at - 1,
      applied: [],
    },
  );
  expect(saved.ok).toBe(true);
  return at;
}

/** A reader whose every upstream read confirms the target, counting the reads. */
function counting(ports: ReturnType<typeof fixture>["ports"]) {
  const reads: string[] = [];
  const read = hostWorldReader(
    ports,
    upstream(async (_unit, request) => {
      reads.push(request.target);
      return ok({
        writes: [{ target: request.target, kind: "pull", facts: [] }],
        notModified: true,
      });
    }),
  );
  return { read, reads };
}

test("the watch credential reads pull requests and nothing else", async () => {
  const { ports, context, close } = fixture();
  try {
    const at = await staleCopies(ports, context, 1);
    const { read } = counting(ports);
    for (const target of [
      { kind: "repo", repository: REPO },
      { kind: "issue", repository: REPO, issue: 2 },
      { kind: "queue", queue: "ENG" },
    ]) {
      const refused = await read(context, pass("a"), {
        targets: [TARGET, target],
        notOlderThan: at,
      });
      expect(refused.ok && refused.value.status).toBe(403);
      expect(refused.ok && JSON.parse(refused.value.body)).toEqual({
        error: {
          code: "outside-scope",
          reason: "the watch credential reads pull requests only",
        },
      });
    }
    const answer = await read(context, pass("a"), {
      targets: [TARGET],
      notOlderThan: at,
    });
    expect(answer.ok && JSON.parse(answer.value.body)).toMatchObject({
      targets: [{ target: "pull:1", confirmedAt: at }],
    });
  } finally {
    close();
  }
});

test("a host's passes read through within an allowance of their own, which the host's reads never spend, nor theirs the host's", async () => {
  const { ports, context, close } = fixture();
  try {
    const at = await staleCopies(ports, context, 42);
    const { read, reads } = counting(ports);
    const pull = (number: number) => ({ ...TARGET, pull: number });
    // The host spends its whole allowance for the minute.
    const hosts = await read(context, host("a"), {
      targets: Array.from({ length: 30 }, (_, index) => pull(index + 1)),
      notOlderThan: at,
    });
    expect(hosts.ok && JSON.parse(hosts.value.body).failures).toBeUndefined();
    const spent = await read(context, host("a"), {
      targets: [pull(31)],
      notOlderThan: at,
    });
    expect(spent.ok && JSON.parse(spent.value.body).failures).toEqual([
      { index: 0, code: "rate-limited", cause: "read-through-budget" },
    ]);
    // Its passes still read through, ten a minute among them.
    for (let number = 32; number < 42; number++) {
      const served = await read(context, pass("a"), {
        targets: [pull(number)],
        notOlderThan: at,
      });
      expect(served.ok && JSON.parse(served.value.body)).toMatchObject({
        targets: [{ target: `pull:${number}`, confirmedAt: at }],
      });
    }
    const passSpent = await read(context, pass("a"), {
      targets: [pull(42)],
      notOlderThan: at,
    });
    expect(passSpent.ok && JSON.parse(passSpent.value.body).failures).toEqual([
      { index: 0, code: "rate-limited", cause: "read-through-budget" },
    ]);
    expect(reads).toHaveLength(40);

    // A new minute: the passes' reads first leave the host's allowance whole.
    ports.advance(60_000);
    const later = ports.clock.now();
    const next = { ...context, deadlineAt: later + 1_000 };
    const marked = await ports.storage.run(
      context,
      repositoryPartition(REPO),
      writeWorld,
      {
        writes: Array.from({ length: 42 }, (_, index) => ({
          target: `pull:${index + 1}`,
          kind: "pull" as const,
          facts: [],
        })),
        read: { at: later - 1, swept: false },
        now: later - 1,
        applied: [],
      },
    );
    expect(marked.ok).toBe(true);
    for (let number = 1; number <= 10; number++)
      await read(next, pass("a"), {
        targets: [pull(number)],
        notOlderThan: later,
      });
    const own = await read(next, host("a"), {
      targets: Array.from({ length: 30 }, (_, index) => pull(index + 11)),
      notOlderThan: later,
    });
    // Pull 31 still waits on the background read its spent allowance
    // scheduled, so the new minute's allowance is not spent on it again.
    expect(own.ok && JSON.parse(own.value.body).failures).toEqual([
      { index: 20, code: "unreachable", cause: "refresh-pending" },
    ]);
    expect(reads).toHaveLength(79);
  } finally {
    close();
  }
});

test("each target a read answers is counted by its caller: the host, or a pass", async () => {
  const { ports, context, close } = fixture();
  try {
    const at = await staleCopies(ports, context, 2);
    const metrics: Array<{ name: string; labels?: Record<string, string> }> =
      [];
    const observed = {
      ...ports,
      observability: {
        ...ports.observability,
        metric: (unit: UnitContext, metric: (typeof metrics)[number]) => {
          metrics.push(metric);
          return ports.observability.metric(unit, metric as never);
        },
      },
    } as typeof ports;
    const read = hostWorldReader(
      observed,
      upstream(async (_unit, request) =>
        ok({
          writes: [{ target: request.target, kind: "pull", facts: [] }],
          notModified: true,
        }),
      ),
    );
    await read(context, host("a"), { targets: [TARGET], notOlderThan: at });
    await read(context, pass("a"), {
      targets: [{ ...TARGET, pull: 2 }],
      notOlderThan: at,
    });
    await read(context, pass("a"), { targets: [TARGET], notOlderThan: at });
    expect(
      metrics
        .filter((metric) => metric.name === "hub_read_targets")
        .map((metric) => metric.labels),
    ).toEqual([
      { host: "a", caller: "host", served: "through" },
      { host: "a", caller: "pass", served: "through" },
      { host: "a", caller: "pass", served: "copy" },
    ]);
  } finally {
    close();
  }
});
