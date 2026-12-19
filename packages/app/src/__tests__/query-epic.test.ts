import { expect, test } from "bun:test";
import type {
  IssueDependencyRef,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import { epicGraph } from "../epic-graph.ts";
import {
  displayHost,
  KeysetPages,
  lookupFilter,
  withTieBreak,
} from "../query.ts";
import { ready } from "./fixtures.ts";

test("lookup distinguishes typed shortcuts from title queries", () => {
  expect(lookupFilter("Owner/Repo#42")).toEqual({
    pullRefs: [{ repoId: "owner/repo", prNumber: 42 }],
  });
  expect(lookupFilter("42")).toEqual({ pullRefs: [{ prNumber: 42 }] });
  expect(lookupFilter("ENG-42")).toEqual({ issueKeys: ["ENG-42"] });
  expect(lookupFilter("EPIC-42")).toEqual({ epicIds: ["EPIC-42"] });
  expect(lookupFilter("title: foo.bar")).toEqual({ titleContains: "foo.bar" });
  expect(lookupFilter("owner/repo42")).toEqual({ query: "owner/repo42" });
});

test("keyset navigation remembers only prior page starts and breaks sort ties", () => {
  const pages = new KeysetPages();
  expect(pages.cursor).toBeUndefined();
  expect(pages.next("nextPage")).toBe(true);
  expect(pages.cursor).toBe("nextPage");
  expect(pages.next("lastPage")).toBe(true);
  expect(pages.next("nextPage")).toBe(false);
  pages.back();
  expect(pages.cursor).toBe("nextPage");
  pages.reset();
  expect(pages.cursor).toBeUndefined();
  expect(withTieBreak([{ field: "updatedAtMs", direction: "desc" }])).toEqual([
    { field: "updatedAtMs", direction: "desc" },
    { field: "workId", direction: "asc" },
  ]);
  expect(
    withTieBreak([
      { field: "priority", direction: "asc" },
      { field: "updatedAtMs", direction: "desc" },
      { field: "closedAtMs", direction: "desc" },
      { field: "driveState", direction: "asc" },
    ]),
  ).toEqual([
    { field: "priority", direction: "asc" },
    { field: "updatedAtMs", direction: "desc" },
    { field: "closedAtMs", direction: "desc" },
    { field: "workId", direction: "asc" },
  ]);
  expect(
    withTieBreak([
      { field: "priority", direction: "asc" },
      { field: "updatedAtMs", direction: "desc" },
      { field: "closedAtMs", direction: "desc" },
      { field: "workId", direction: "desc" },
    ]),
  ).toEqual([
    { field: "priority", direction: "asc" },
    { field: "updatedAtMs", direction: "desc" },
    { field: "closedAtMs", direction: "desc" },
    { field: "workId", direction: "desc" },
  ]);
});

test("an explicit null host and a hidden host have different presentations", () => {
  const { hostId, ...withoutHost } = ready;
  expect(hostId).toBeNull();
  expect(displayHost(ready, new Map())).toBe("Unclaimed");
  expect(displayHost(withoutHost, new Map())).toBe("Host unavailable");
  expect(displayHost({ ...ready, hostId: "peer" }, new Map())).toBe(
    "Host unavailable",
  );
});

const ref = (namespace: string, issueId: string): IssueDependencyRef => ({
  trackerInstanceId: "tracker",
  namespace,
  issueId,
  issueKey: "ENG-42",
});
const issue = (
  workId: string,
  issueRef: IssueDependencyRef,
  blockedBy: IssueDependencyRef[],
): ViewerRowUpdate => ({
  workId,
  issueRef,
  issueKey: issueRef.issueKey,
  blockedBy,
  epicId: "epic",
  repoId: "example/app",
  state: "queued",
  workflowState: "queued",
  evidenceRevision: 1,
  updatedAtMs: ready.updatedAtMs,
  hostId: null,
});

test("epic edges connect canonical sources and report unseen prerequisites without an endpoint", () => {
  const prerequisite = ref("one", "first");
  const dependent = issue("dependent", ref("one", "second"), [
    prerequisite,
    ref("hidden", "third"),
  ]);
  const graph = epicGraph(
    [
      issue("prerequisite", prerequisite, []),
      issue("peer-key", ref("two", "first"), []),
      dependent,
    ],
    "epic",
  );
  expect(graph.issues.size).toBe(3);
  expect(graph.edges.map(({ from, to }) => [from.workId, to.workId])).toEqual([
    ["prerequisite", "dependent"],
  ]);
  expect(graph.unresolved.size).toBe(1);
  expect(
    graph.layers.map((layer) => layer.map((entry) => entry.workId)),
  ).toEqual([["prerequisite", "peer-key"], ["dependent"]]);
});

test("cycles and downstream dependencies remain unresolved", () => {
  const one = ref("one", "first");
  const two = ref("one", "second");
  const three = ref("one", "third");
  const graph = epicGraph(
    [
      issue("one", one, [two]),
      issue("two", two, [one]),
      issue("three", three, [two]),
    ],
    "epic",
  );
  expect(graph.cyclic).toBe(true);
  expect(graph.edges).toEqual([]);
  expect(graph.unresolved.size).toBe(3);
});
