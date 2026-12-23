import { expect, test } from "bun:test";
import {
  classifyWorktree,
  historyVeto,
  type WorktreeEvidence,
} from "../../../../packages/harness/src/gc/kinds/worktree-evidence.ts";

const guard = 7 * 86_400_000;
function evidence(overrides: Partial<WorktreeEvidence> = {}): WorktreeEvidence {
  return {
    dirty: false,
    hiddenIndexChanges: false,
    operation: null,
    ignoredContent: { rebuildable: [], setAside: [], other: [] },
    requests: [{ state: "MERGED", head: "a".repeat(40) }],
    localOnlyCommits: false,
    mergedHeadCovers: true,
    aheadOfBase: 0,
    held: false,
    idleMs: guard + 1,
    detachedHead: false,
    ...overrides,
  };
}
test("an open pull request is described by branch or detached HEAD as the tree is", () => {
  const open = [{ state: "OPEN" as const, head: "b".repeat(40) }];
  expect(classifyWorktree(evidence({ requests: open }), guard)).toEqual({
    state: "live",
    reason: "branch has an open pull request",
  });
  expect(
    classifyWorktree(evidence({ requests: open, detachedHead: true }), guard),
  ).toEqual({
    state: "live",
    reason: "detached HEAD has an open pull request",
  });
  expect(historyVeto(evidence({ requests: open }))).toEqual({
    state: "live",
    reason: "branch has an open pull request",
  });
  expect(historyVeto(evidence({ requests: open, detachedHead: true }))).toEqual(
    {
      state: "live",
      reason: "detached HEAD has an open pull request",
    },
  );
});
test("a merged branch with an open pull request stays live", () => {
  expect(
    classifyWorktree(
      evidence({
        requests: [
          { state: "MERGED", head: "a".repeat(40) },
          { state: "OPEN", head: "b".repeat(40) },
        ],
      }),
      guard,
    ).state,
  ).toBe("live");
});
test("a squash-merged head covers commits absent from the base history", () => {
  expect(
    classifyWorktree(
      evidence({ localOnlyCommits: true, mergedHeadCovers: true }),
      guard,
    ),
  ).toMatchObject({ state: "dead", reportOnly: expect.any(String) });
});
test("a commit made after the recorded merged head vetoes retirement", () => {
  expect(
    classifyWorktree(
      evidence({ localOnlyCommits: true, mergedHeadCovers: false }),
      guard,
    ).state,
  ).toBe("live");
});
test("closed worktrees require every commit to be on a remote branch", () => {
  const requests = [{ state: "CLOSED" as const, head: "a".repeat(40) }];
  expect(
    classifyWorktree(evidence({ requests, localOnlyCommits: true }), guard)
      .state,
  ).toBe("live");
  expect(
    classifyWorktree(evidence({ requests, localOnlyCommits: false }), guard),
  ).toMatchObject({ state: "dead", reportOnly: expect.any(String) });
});
test("age does not replace registration of a worktree without a pull request", () => {
  expect(
    classifyWorktree(evidence({ requests: [], aheadOfBase: 0 }), guard).state,
  ).toBe("finding");
  expect(
    classifyWorktree(evidence({ requests: [], aheadOfBase: 1 }), guard).state,
  ).toBe("live");
});
test("dirty files, hidden index flags, operations and process holders independently veto", () => {
  for (const overrides of [
    { dirty: true },
    { hiddenIndexChanges: true },
    { operation: "merge" },
    { held: true },
    { idleMs: 0 },
  ])
    expect(classifyWorktree(evidence(overrides), guard).state).toBe("live");
});
test("unknown forge, process, ancestry and idle evidence fails closed", () => {
  for (const overrides of [
    { requests: null },
    { held: null },
    { localOnlyCommits: null },
    { idleMs: null },
    { localOnlyCommits: true, mergedHeadCovers: null },
  ])
    expect(classifyWorktree(evidence(overrides), guard).state).toBe(
      "unverified",
    );
});
test("ignored local content needs independent preservation evidence", () => {
  expect(
    classifyWorktree(
      evidence({
        ignoredContent: { rebuildable: [], setAside: [], other: [".env"] },
      }),
      guard,
    ),
  ).toMatchObject({
    state: "finding",
    reason: expect.stringContaining(".env"),
  });
});
test("a dependency directory alongside another ignored path still vetoes, naming the other path", () => {
  const proof = classifyWorktree(
    evidence({
      ignoredContent: {
        rebuildable: ["node_modules/.bin/tsc"],
        setAside: [],
        other: [".context/notes.md"],
      },
    }),
    guard,
  );
  expect(proof.state).toBe("finding");
  expect(proof.reason).toContain(".context/notes.md");
  expect(proof.reason).not.toContain("node_modules");
});
test("a dependency directory is the only ignored content and does not veto", () => {
  expect(
    classifyWorktree(
      evidence({
        ignoredContent: {
          rebuildable: ["node_modules/.bin/tsc", "website/node_modules/x"],
          setAside: [{ path: ".context/scratch/", rule: "jig-scratch" }],
          other: [],
        },
      }),
      guard,
    ).state,
  ).toBe("dead");
});
test("a planned one-time archive lifts the ignored-content veto and no other", () => {
  const unaccounted = {
    ignoredContent: { rebuildable: [], setAside: [], other: [".env"] },
    archive: { paths: [".env"], bytes: 9 },
  };
  expect(classifyWorktree(evidence(unaccounted), guard).state).toBe("dead");
  for (const overrides of [{ dirty: true }, { idleMs: 0 }])
    expect(
      classifyWorktree(evidence({ ...unaccounted, ...overrides }), guard).state,
    ).toBe("live");
});
test("a runtime's registry stands in for session admission, and only it", () => {
  const coordinated = classifyWorktree(evidence({ coordinated: true }), guard);
  expect(coordinated.state).toBe("dead");
  expect(coordinated.reportOnly).toBeUndefined();
  expect(coordinated.reason).toContain("registry shows no agent");
  for (const overrides of [{ held: true }, { idleMs: 0 }, { dirty: true }])
    expect(
      classifyWorktree(evidence({ ...overrides, coordinated: true }), guard)
        .state,
    ).toBe("live");
  expect(
    classifyWorktree(evidence({ requests: [], coordinated: true }), guard)
      .state,
  ).toBe("finding");
});
test("an agent tool's worktree needs no registry, only no holder and the idle guard", () => {
  const merged = classifyWorktree(evidence({ agentTool: true }), guard);
  expect(merged.state).toBe("dead");
  expect(merged.reportOnly).toBeUndefined();
  expect(merged.reason).toContain("an agent tool's worktree");
  const bare = classifyWorktree(
    evidence({ requests: [], aheadOfBase: 0, agentTool: true }),
    guard,
  );
  expect(bare.state).toBe("dead");
  expect(bare.reportOnly).toBeUndefined();
  for (const overrides of [
    { held: true },
    { held: null },
    { idleMs: 0 },
    { dirty: true },
    { requests: [], aheadOfBase: 1 },
    { localOnlyCommits: true, mergedHeadCovers: false },
    { requests: [{ state: "OPEN" as const, head: "a".repeat(40) }] },
  ])
    expect(
      classifyWorktree(evidence({ ...overrides, agentTool: true }), guard)
        .state,
    ).not.toBe("dead");
});
