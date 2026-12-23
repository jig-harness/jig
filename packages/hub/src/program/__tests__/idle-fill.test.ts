import { expect, test } from "bun:test";
import { idleFillPolicy, matchesIdleFill } from "../idle-fill-policy.ts";

const policy = idleFillPolicy({
  readyLabel: "ready for fill",
  states: ["state:backlog"],
  types: ["Bug", "Feature"],
  labels: ["small"],
  excludeLabels: ["needs-design"],
  lowestPriority: 3,
  limit: 2,
});

const candidate = {
  labels: ["ready for fill", "state:backlog", "small"],
  type: "Bug",
  priority: 2,
  inCoreObjective: false,
};

test("idle-fill filters can only narrow owner-approved eligibility", () => {
  expect(matchesIdleFill(policy, candidate)).toBe(true);
  expect(matchesIdleFill(policy, { ...candidate, type: "Feature" })).toBe(
    false,
  );
  expect(
    matchesIdleFill(policy, { ...candidate, priority: 1, type: "Feature" }),
  ).toBe(true);
  expect(
    matchesIdleFill(policy, {
      ...candidate,
      type: "Feature",
      priority: 3,
      inCoreObjective: true,
    }),
  ).toBe(true);
  expect(
    matchesIdleFill(policy, {
      ...candidate,
      priority: 4,
      inCoreObjective: true,
    }),
  ).toBe(false);
  expect(
    matchesIdleFill(policy, {
      ...candidate,
      priority: null,
      inCoreObjective: true,
    }),
  ).toBe(false);
});

test("idle fill requires the readiness marker and every configured filter", () => {
  for (const label of candidate.labels) {
    expect(
      matchesIdleFill(policy, {
        ...candidate,
        labels: candidate.labels.filter((entry) => entry !== label),
      }),
    ).toBe(false);
  }
  for (const label of ["needs-design", "hitl:technical", "manual-ops"]) {
    expect(
      matchesIdleFill(policy, {
        ...candidate,
        labels: [...candidate.labels, label],
      }),
    ).toBe(false);
  }
  expect(
    matchesIdleFill(policy, { ...candidate, priority: 1, type: "Security" }),
  ).toBe(false);
});

test("idle fill is absent by default and rejects malformed policy", () => {
  expect(idleFillPolicy(undefined)).toBeUndefined();
  expect(idleFillPolicy({ readyLabel: "ready", limit: 1 })).toEqual({
    readyLabel: "ready",
    limit: 1,
  });
  for (const invalid of [
    {},
    { ...policy, limit: 0 },
    { ...policy, types: [] },
    { ...policy, excludeLabels: ["Small"] },
    { ...policy, premium: true },
  ]) {
    expect(() => idleFillPolicy(invalid)).toThrow();
  }
});

test("core work needs a priority only when the repository sets a floor", () => {
  const noFloor = idleFillPolicy({ readyLabel: "ready for fill", limit: 1 });
  expect(
    matchesIdleFill(noFloor, {
      ...candidate,
      priority: null,
      inCoreObjective: true,
    }),
  ).toBe(true);
  expect(
    matchesIdleFill(noFloor, {
      ...candidate,
      priority: null,
      inCoreObjective: false,
    }),
  ).toBe(false);
});
