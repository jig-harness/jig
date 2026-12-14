import { describe, expect, test } from "bun:test";
import { budgetCounts } from "../budget-counts.ts";
import type { Enrollment } from "../host-operations.ts";
import type { HostScope } from "../host-wire.ts";

const NOW = 1_000_000;

function enrolled(
  host: string,
  scope: HostScope,
  live: { revokedAt?: number; expiresAt?: number } = {},
): Enrollment {
  return {
    host,
    scope,
    request: {
      ...scope,
      name: host,
      user: "operator",
      machineId: host,
      version: "1.0.0",
      releaseAt: 0,
      publicKey: "key",
    },
    enrolledAt: 0,
    expiresAt: live.expiresAt ?? NOW + 1,
    revokedAt: live.revokedAt ?? null,
  };
}

const ENG = { repositories: ["acme/widgets"], queues: ["ENG"] };
const OPS = { repositories: ["other/tools"], queues: ["OPS"] };

describe("budgetCounts", () => {
  const hosts = [
    enrolled("a", ENG),
    enrolled("b", { repositories: ["acme/gadgets"], queues: ["eng"] }),
    enrolled("c", OPS),
  ];

  test("two hosts approved for one queue and one owner each count 2", () => {
    for (const self of ["a", "b"]) {
      const scope = hosts.find((one) => one.host === self)?.scope ?? ENG;
      const counts = budgetCounts(self, scope, hosts);
      expect(counts.tracker.scopes).toEqual([{ scope: "ENG", hosts: 2 }]);
      expect(counts.forge.scopes).toEqual([{ scope: "acme", hosts: 2 }]);
    }
  });

  test("a host with a different scope counts 1 for its own", () => {
    const counts = budgetCounts("c", OPS, hosts);
    expect(counts.tracker.scopes).toEqual([{ scope: "OPS", hosts: 1 }]);
    expect(counts.forge.scopes).toEqual([{ scope: "other", hosts: 1 }]);
  });

  test("the service's count is every host approved for any of its scopes", () => {
    const counts = budgetCounts("c", OPS, hosts);
    expect(counts.forge.hosts).toBe(3);
    expect(counts.tracker.hosts).toBe(3);
  });

  test("a host with no queue may read a tracker through its repositories, so it counts", () => {
    const counts = budgetCounts(
      "d",
      { repositories: ["acme/widgets"], queues: [] },
      [
        ...hosts,
        enrolled("e", { repositories: ["acme/x"], queues: [] }),
        enrolled("n", { repositories: [], queues: [] }),
      ],
    );
    expect(counts.tracker).toEqual({ hosts: 5, scopes: [] });
    expect(counts.forge).toEqual({
      hosts: 5,
      scopes: [{ scope: "acme", hosts: 4 }],
    });
  });

  test("a revoked host does not count, and one with an expired credential does", () => {
    const counts = budgetCounts("a", ENG, [
      enrolled("a", ENG),
      enrolled("r", ENG, { revokedAt: NOW - 1 }),
      enrolled("x", ENG, { expiresAt: NOW }),
    ]);
    expect(counts.tracker).toEqual({
      hosts: 2,
      scopes: [{ scope: "ENG", hosts: 2 }],
    });
  });
});
