/**
 * `excludeReason`: which issues may join a batch, fail-closed, and which one
 * reason each held-back issue reports.
 */
import { describe, expect, it } from "bun:test";
import {
  describeReason,
  excludeReason,
  partition,
  sanitizeForDisplay,
  stateStanding,
} from "../../../../packages/harness/src/skills/work-batch/lib/eligibility.ts";
import { gapLines } from "../../../../packages/harness/src/skills/work-batch/lib/gaps.ts";
import { parseCatalog } from "../../../../plugin/shared/change-areas/change-areas-catalog.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  areaNamedBy,
  batchPolicy,
  policyFrom,
} from "../../../../packages/harness/src/skills/work-batch/lib/policy.ts";
import { lintTaxonomyText } from "../../../../plugin/shared/taxonomy/taxonomy.ts";
import { catalog, issue, OVERLAY, policy, relabel } from "./helpers.ts";

const none = { claimed: new Set<string>() };
const P = policy({
  work_batch: {
    sizes: ["xs", "small", "medium", "large", "xl"],
    solo_flags: ["privacy-review"],
  },
});
const base = issue("ENG-1").labels;

describe("solo-only flags", () => {
  it("admits an issue that carries none", () => {
    expect(excludeReason(issue("ENG-1"), P, none)).toBeNull();
  });

  it("holds back every derived and configured flag, and any hitl facet", () => {
    for (const flag of [
      "hitl",
      "manual-ops",
      "api-review",
      "db-migration",
      "privacy-review",
      "hitl:legal",
    ])
      expect(
        excludeReason(issue("ENG-1", { labels: [...base, flag] }), P, none),
      ).toEqual({ kind: "solo-flag", flag });
  });

  it("reports the flag rather than a later mismatch", () => {
    const labels = relabel(base, ["small", "bug"], ["large", "db-migration"]);
    expect(excludeReason(issue("ENG-1", { labels }), P, none)).toEqual({
      kind: "solo-flag",
      flag: "db-migration",
    });
  });

  it("reads areas and labels named like Object properties as plain names", () => {
    const named = policy(
      {
        do_item: {
          agents: {
            codearea_areas: {
              "area:billing": "billing",
              "area:core": "constructor",
            },
          },
        },
      },
      parseCatalog({
        areas: {
          billing: { paths: ["src/billing/**"] },
          constructor: { paths: ["src/core/**"] },
        },
      }),
    );
    const labels = [...relabel(base, ["area:billing"]), "area:core"];
    expect(excludeReason(issue("ENG-1", { labels }), named, none)).toBeNull();
    for (const label of ["constructor", "__proto__"])
      expect(
        excludeReason(issue("ENG-1", { labels: [...base, label] }), P, none),
      ).toBeNull();
  });

  it("does not hold back the follow-up label: provenance is not a gate", () => {
    expect(
      excludeReason(
        issue("ENG-1", { labels: [...base, "pr-followup"] }),
        P,
        none,
      ),
    ).toBeNull();
  });
});

describe("fail-closed reads", () => {
  it("holds back an issue whose labels came back truncated, before any label verdict", () => {
    const truncated = issue("ENG-1", {
      labels: ["small", "web", "bug", "area:billing"],
      truncated: ["labels"],
    });
    expect(excludeReason(truncated, P, none)).toEqual({
      kind: "truncated",
      lists: ["labels"],
    });
    // Even an issue whose visible labels would admit or refuse it otherwise.
    const flagged = { ...truncated, labels: [...truncated.labels, "hitl"] };
    expect(excludeReason(flagged, P, none)?.kind).toBe("truncated");
  });
});

describe("size", () => {
  it("admits every batchable size and tells no size from too large", () => {
    for (const size of ["xs", "small", "medium"])
      expect(
        excludeReason(
          issue("ENG-1", { labels: relabel(base, ["small"], [size]) }),
          P,
          none,
        ),
      ).toBeNull();
    expect(
      excludeReason(
        issue("ENG-1", { labels: relabel(base, ["small"], ["large"]) }),
        P,
        none,
      ),
    ).toEqual({ kind: "not-batchable-size", size: "large" });
    expect(
      excludeReason(
        issue("ENG-1", { labels: relabel(base, ["small"]) }),
        P,
        none,
      ),
    ).toEqual({ kind: "not-batchable-size", size: null });
  });

  it("holds back two size labels rather than picking one", () => {
    expect(
      excludeReason(issue("ENG-1", { labels: [...base, "large"] }), P, none),
    ).toEqual({ kind: "conflicting-size-labels", sizes: ["large", "small"] });
  });

  it("reads a batchable, too-large or conflicting size label in another case", () => {
    const of = (labels: string[]) =>
      excludeReason(issue("ENG-1", { labels }), P, none);
    expect(of(["SMALL", "web", "bug", "area:billing"])).toBeNull();
    expect(of(["LARGE", "web", "bug", "area:billing"])).toEqual({
      kind: "not-batchable-size",
      size: "LARGE",
    });
    expect(of(["SMALL", "LARGE", "web", "bug", "area:billing"])).toEqual({
      kind: "conflicting-size-labels",
      sizes: ["LARGE", "SMALL"],
    });
  });
});

describe("repository, type and context", () => {
  it("holds back another repository, two repositories and none", () => {
    const of = (labels: string[]) =>
      excludeReason(issue("ENG-1", { labels }), P, none);
    expect(of(relabel(base, ["web"], ["api"]))).toEqual({
      kind: "wrong-repo",
      repo: "api",
    });
    expect(of([...base, "api"])).toEqual({
      kind: "conflicting-repo-labels",
      repos: ["api", "web"],
    });
    expect(of(relabel(base, ["web"]))).toEqual({
      kind: "wrong-repo",
      repo: null,
    });
  });

  it("admits an issue with no repository label where the tracker is one GitHub repository's", () => {
    const own = policy({
      issue_tracker: { adapter: "github" },
      review: {
        repo_label: "web",
        taxonomy: {
          repos: ["web"],
          types: ["bug", "feature", "chore"],
          context_prefixes: ["area:", "domain:", "agent:"],
          ownership_prefixes: ["team:"],
        },
      },
      work_batch: { sizes: ["xs", "small", "medium", "large", "xl"] },
    });
    const labels = relabel(base, ["web"]);
    expect(excludeReason(issue("ENG-1", { labels }), own, none)).toBeNull();
    // The repository label is still accepted, and still counted once.
    expect(excludeReason(issue("ENG-1"), own, none)).toBeNull();
    // The same issue stays held back on a tracker that holds other repositories.
    expect(excludeReason(issue("ENG-1", { labels }), P, none)).toEqual({
      kind: "wrong-repo",
      repo: null,
    });
  });

  it("reads repository and type labels in another case", () => {
    const of = (labels: string[]) =>
      excludeReason(issue("ENG-1", { labels }), P, none);
    expect(of(["small", "WEB", "BUG", "area:billing"])).toBeNull();
    expect(of(["small", "API", "bug", "area:billing"])).toEqual({
      kind: "wrong-repo",
      repo: "API",
    });
    expect(of(["small", "WEB", "API", "bug", "area:billing"])).toEqual({
      kind: "conflicting-repo-labels",
      repos: ["API", "WEB"],
    });
    expect(of(["small", "web", "BUG", "FEATURE", "area:billing"])).toEqual({
      kind: "conflicting-type-labels",
      types: ["BUG", "FEATURE"],
    });
  });

  it("holds back no type and two types", () => {
    const of = (labels: string[]) =>
      excludeReason(issue("ENG-1", { labels }), P, none);
    expect(of(relabel(base, ["bug"]))).toEqual({ kind: "no-type-label" });
    expect(of([...base, "feature"])).toEqual({
      kind: "conflicting-type-labels",
      types: ["bug", "feature"],
    });
  });

  it("skips each check the repository does not configure", () => {
    const bare = policy({ review: {} });
    expect(
      excludeReason(
        issue("ENG-1", { labels: ["small", "area:billing"] }),
        bare,
        none,
      ),
    ).toBeNull();
  });

  it("holds back an issue with no context label", () => {
    expect(
      excludeReason(
        issue("ENG-1", { labels: ["small", "web", "bug"] }),
        P,
        none,
      ),
    ).toEqual({ kind: "no-context-label" });
  });

  it("holds back an issue whose only area labels name no area, and admits one known beside a typo", () => {
    // Without context prefixes the area check alone sees the typo.
    const noContext = policy({
      review: {
        repo_label: "web",
        taxonomy: {
          repos: ["web"],
          types: ["bug"],
          ownership_prefixes: ["team:"],
        },
      },
    });
    expect(
      excludeReason(
        issue("ENG-1", {
          labels: relabel(base, ["area:billing"], ["area:biling"]),
        }),
        noContext,
        none,
      ),
    ).toEqual({ kind: "unknown-area-label", labels: ["area:biling"] });
    expect(
      excludeReason(
        issue("ENG-1", { labels: [...base, "area:biling"] }),
        P,
        none,
      ),
    ).toBeNull();
  });
});

describe("context labels the configuration does not know", () => {
  it("holds back an issue whose every context label is unknown", () => {
    for (const unknown of ["agent:bogus", "domain:typo"])
      expect(
        excludeReason(
          issue("ENG-1", { labels: ["small", "web", "bug", unknown] }),
          P,
          none,
        ),
      ).toEqual({ kind: "unknown-context-label", labels: [unknown] });
  });

  it("knows the labels do_item.agents.labels routes and the catalog's own labels", () => {
    const routed = policy({
      do_item: {
        agents: {
          codearea_areas: { "area:billing": "billing" },
          labels: { "agent:backend": "backend-dev" },
        },
      },
    });
    expect(
      excludeReason(
        issue("ENG-1", { labels: ["small", "web", "bug", "agent:backend"] }),
        routed,
        none,
      ),
    ).toBeNull();
    expect(routed.knownContextLabels).toContain("agent:backend");
    expect(routed.knownContextLabels).toContain("domain:payments");
    // One known context label beside a typo is enough.
    expect(
      excludeReason(
        issue("ENG-1", { labels: [...base, "agent:bogus"] }),
        P,
        none,
      ),
    ).toBeNull();
  });
});

describe("context labels the label taxonomy declares", () => {
  // Context labels no route and no catalog area names, declared by the
  // taxonomy, beside a category outside the context prefixes.
  const TAXONOMY = `version: 1
types: [{ id: bug }, { id: feature }, { id: chore }]
statuses: [{ id: todo }]
flags: []
categories:
  - id: domain
    prefix: "domain:"
    labels: [{ id: ledger }]
  - id: agent
    prefix: "agent:"
    labels: [{ id: frontend }]
  - id: area
    prefix: "area:"
    labels: [{ id: frontend }]
  - id: team
    prefix: "team:"
    labels: [{ id: core }]
`;
  const taxonomy = () => {
    const lint = lintTaxonomyText(TAXONOMY);
    expect(lint.problems).toEqual([]);
    return lint.taxonomy;
  };
  const declared = batchPolicy(OVERLAY, catalog(), null, taxonomy());
  const only = (label: string) =>
    issue("ENG-1", { labels: ["small", "web", "bug", label] });

  it("admits an issue whose only context label the taxonomy declares", () => {
    for (const label of ["domain:ledger", "agent:frontend", "area:frontend"])
      expect(excludeReason(only(label), declared, none)).toBeNull();
  });

  it("still holds back an unknown area-shaped label beside other context", () => {
    const candidate = only("domain:ledger");
    candidate.labels.push("area:fronted");
    expect(excludeReason(candidate, declared, none)).toEqual({
      kind: "unknown-area-label",
      labels: ["area:fronted"],
    });
  });

  it("does not report a taxonomy context label as a labelling-gap blocker", () => {
    const gap = {
      identifier: "ENG-1",
      title: "Without a size",
      url: null,
      labels: ["web", "bug", "area:frontend"],
      missing: ["size" as const],
      isEpic: false,
    };
    expect(gapLines([gap], declared).at(-1)).toBe(
      "  ENG-1  Without a size  (no size)",
    );
  });

  it("still holds back a context label the taxonomy does not declare", () => {
    expect(excludeReason(only("domain:typo"), declared, none)).toEqual({
      kind: "unknown-context-label",
      labels: ["domain:typo"],
    });
  });

  it("adds no label outside the context prefixes, and names no area", () => {
    expect(declared.knownContextLabels).not.toContain("team:core");
    expect(declared.knownAreaLabels).not.toContain("area:frontend");
    expect(areaNamedBy(declared, "area:frontend")).toBeUndefined();
    expect(declared.areaLabelPrefixes).toEqual(policy().areaLabelPrefixes);
  });

  it("is unchanged with no taxonomy", () => {
    expect(batchPolicy(OVERLAY, catalog()).knownContextLabels).toEqual(
      policy().knownContextLabels,
    );
    expect(excludeReason(only("domain:ledger"), policy(), none)).toEqual({
      kind: "unknown-context-label",
      labels: ["domain:ledger"],
    });
  });

  it("still requires a known area for an area-prefixed agent route without a taxonomy", () => {
    const routed = policy({
      do_item: {
        agents: {
          codearea_areas: { "area:billing": "billing" },
          labels: { "area:frontend": "frontend-dev" },
        },
      },
    });
    expect(excludeReason(only("area:frontend"), routed, none)).toEqual({
      kind: "unknown-area-label",
      labels: ["area:frontend"],
    });
  });

  it("reads the taxonomy issue_tracker.taxonomy names from the repository", () => {
    const dir = mkdtempSync(join(tmpdir(), "work-batch-taxonomy-"));
    try {
      writeFileSync(join(dir, "labels.yaml"), TAXONOMY);
      const read = (setting?: string) =>
        policyFrom(
          {
            ...OVERLAY,
            issue_tracker: {
              ...(OVERLAY.issue_tracker as Record<string, unknown>),
              ...(setting === undefined ? {} : { taxonomy: setting }),
            },
          },
          catalog(),
          dir,
        );
      // With a taxonomy, type is the issue's facet.
      const typed = { ...only("domain:ledger"), type: "bug" };
      expect(excludeReason(typed, read("labels.yaml"), none)).toBeNull();
      // The default label-taxonomy.yaml is absent: nothing is added.
      expect(read().knownContextLabels).toEqual(policy().knownContextLabels);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("sizes with work_batch.sizes", () => {
  it("still recognises a size only review.taxonomy.sizes lists", () => {
    const both = policy({
      work_batch: { sizes: ["xs", "small", "medium", "large"] },
      review: {
        repo_label: "web",
        taxonomy: {
          repos: ["web"],
          types: ["bug"],
          sizes: ["xl"],
          context_prefixes: ["area:"],
          ownership_prefixes: ["team:"],
        },
      },
    });
    expect(both.knownSizes).toEqual(["xs", "small", "medium", "large", "xl"]);
    expect(
      excludeReason(issue("ENG-1", { labels: [...base, "xl"] }), both, none),
    ).toEqual({ kind: "conflicting-size-labels", sizes: ["small", "xl"] });
  });
});

describe("sizes without work_batch.sizes", () => {
  const unlisted = policy({ work_batch: {} });

  it("holds back two batchable sizes", () => {
    expect(
      excludeReason(
        issue("ENG-1", { labels: [...base, "xs"] }),
        unlisted,
        none,
      ),
    ).toEqual({ kind: "conflicting-size-labels", sizes: ["small", "xs"] });
  });

  it("recognises the sizes review.taxonomy.sizes lists, and says what it cannot see", () => {
    const listed = policy({
      work_batch: {},
      review: {
        repo_label: "web",
        taxonomy: {
          repos: ["web"],
          types: ["bug"],
          sizes: ["xs", "small", "large"],
          context_prefixes: ["area:"],
          ownership_prefixes: ["team:"],
        },
      },
    });
    expect(listed.knownSizes).toEqual(["xs", "small", "medium", "large"]);
    expect(
      excludeReason(
        issue("ENG-1", { labels: [...base, "large"] }),
        listed,
        none,
      ),
    ).toEqual({ kind: "conflicting-size-labels", sizes: ["large", "small"] });
    expect(
      excludeReason(
        issue("ENG-1", { labels: relabel(base, ["small"], ["large"]) }),
        listed,
        none,
      ),
    ).toEqual({ kind: "not-batchable-size", size: "large" });
    expect(
      describeReason({ kind: "not-batchable-size", size: null }, unlisted),
    ).toContain("without work_batch.sizes");
  });
});

describe("work that is not a batch item", () => {
  it("holds back an urgent issue and one with no priority, and admits every other priority", () => {
    expect(excludeReason(issue("ENG-1", { priority: 1 }), P, none)).toEqual({
      kind: "urgent",
    });
    expect(excludeReason(issue("ENG-1", { priority: 0 }), P, none)).toEqual({
      kind: "no-priority",
    });
    for (const priority of [2, 3, 4])
      expect(excludeReason(issue("ENG-1", { priority }), P, none)).toBeNull();
  });

  it("reports any other reason before no priority", () => {
    expect(
      excludeReason(
        issue("ENG-1", { priority: 0, assignee: { id: "u", name: "Sam" } }),
        P,
        none,
      ),
    ).toEqual({ kind: "already-assigned", assignee: "Sam" });
  });

  it("holds back an epic by its label and by its open children", () => {
    expect(
      excludeReason(issue("ENG-1", { labels: [...base, "epic"] }), P, none),
    ).toEqual({ kind: "has-open-children" });
    // An epic by its issue type carries no label: the tracker marks it.
    expect(excludeReason(issue("ENG-1", { isEpic: true }), P, none)).toEqual({
      kind: "has-open-children",
    });
    expect(
      excludeReason(issue("ENG-1", { hasOpenChildren: true }), P, none),
    ).toEqual({ kind: "has-open-children" });
  });

  it("holds back a closed issue", () => {
    for (const type of ["completed", "canceled", "duplicate"])
      expect(
        excludeReason(
          issue("ENG-1", { state: { id: "s", name: "Done", type } }),
          P,
          none,
        ),
      ).toEqual({ kind: "already-closed", state: "Done" });
  });

  it("reads a state with no known category by its name, and holds back one it cannot read", () => {
    const at = (name: string, type: string, p = P) =>
      excludeReason(
        issue("ENG-1", { state: { id: "s", name, type } }),
        p,
        none,
      );
    for (const type of ["", "custom"]) {
      expect(at("Done", type)).toEqual({
        kind: "already-closed",
        state: "Done",
      });
      expect(at("In Progress", type)).toEqual({
        kind: "already-started",
        state: "In Progress",
      });
      expect(at("Backlog", type)).toBeNull();
      expect(at("Someday", type)).toEqual({
        kind: "unknown-state",
        state: "Someday",
      });
    }
    const named = policy({
      issue_tracker: {
        adapter: "linear",
        team: "ENG",
        states: { backlog: "Someday" },
      },
    });
    expect(at("someday ", "", named)).toBeNull();
    expect(at("Someday", "backlog")).toBeNull();
  });

  it("reads a state named like an Object property by its configuration only", () => {
    const at = (name: string, p = P) =>
      excludeReason(
        issue("ENG-1", { state: { id: "s", name, type: "" } }),
        p,
        none,
      );
    for (const name of ["constructor", "__proto__", "toString"])
      expect(at(name)).toEqual({ kind: "unknown-state", state: name });
    const done = policy({
      issue_tracker: {
        adapter: "linear",
        team: "ENG",
        states: { done: "Constructor" },
      },
    });
    expect(at("Constructor", done)).toEqual({
      kind: "already-closed",
      state: "Constructor",
    });
  });

  it("holds back an issue assigned to someone, even in the backlog, and one started", () => {
    const assigned = issue("ENG-1", { assignee: { id: "u2", name: "Sam" } });
    expect(excludeReason(assigned, P, none)).toEqual({
      kind: "already-assigned",
      assignee: "Sam",
    });
    const started = issue("ENG-2", {
      state: { id: "s-ip", name: "In Progress", type: "started" },
    });
    expect(excludeReason(started, P, none)).toEqual({
      kind: "already-started",
      state: "In Progress",
    });
  });

  it("admits only the started or assigned issues --claimed names", () => {
    const mine = issue("ENG-1", {
      assignee: { id: "u1", name: "Me" },
      state: { id: "s-ip", name: "In Progress", type: "started" },
    });
    const theirs = { ...mine, identifier: "ENG-2" };
    const claimed = { claimed: new Set(["ENG-1"]) };
    expect(excludeReason(mine, P, claimed)).toBeNull();
    expect(excludeReason(theirs, P, claimed)?.kind).toBe("already-assigned");
  });
});

describe("partition and the reasons people read", () => {
  it("accounts for every issue exactly once", () => {
    const issues = [
      issue("ENG-1"),
      issue("ENG-2", { labels: [...base, "hitl"] }),
      issue("ENG-3", { truncated: ["labels"] }),
    ];
    const { eligible, excluded } = partition(issues, P, none);
    expect(eligible.map((i) => i.identifier)).toEqual(["ENG-1"]);
    expect(excluded.map((e) => e.identifier)).toEqual(["ENG-2", "ENG-3"]);
  });

  it("names the label to add", () => {
    expect(describeReason({ kind: "no-type-label" }, P)).toContain(
      "`bug`, `feature`, `chore`",
    );
    expect(
      describeReason({ kind: "not-batchable-size", size: null }, P),
    ).toContain("`xs`, `small`, `medium`");
    expect(describeReason({ kind: "wrong-repo", repo: null }, P)).toContain(
      "`web`",
    );
  });

  it("strips control characters from tracker text", () => {
    expect(sanitizeForDisplay("a\u001b[2Jb\u0007c\u009bd")).toBe("a[2Jbcd");
    expect(
      describeReason({ kind: "already-assigned", assignee: "x\u001b[1Ay" }, P),
    ).not.toContain("\u001b");
  });
});

describe("a pr_open state with no category", () => {
  it("stands as started work, by its own name or one it shares with in_review", () => {
    for (const name of ["Awaiting Review", "In Review"]) {
      const p = policy({
        issue_tracker: {
          adapter: "linear",
          team: "ENG",
          states: { pr_open: name },
        },
      });
      expect(stateStanding({ name, type: "" }, p)).toBe("started");
    }
  });
});

describe("a blocked state with no category", () => {
  it("stands as started work, never as a batch candidate", () => {
    const p = policy({
      issue_tracker: {
        adapter: "linear",
        team: "ENG",
        states: { blocked: "Blocked" },
      },
    });
    expect(stateStanding({ name: "Blocked", type: "" }, p)).toBe("started");
  });

  it("stands as started work under a recognised open category too", () => {
    const p = policy({
      issue_tracker: {
        adapter: "linear",
        team: "ENG",
        states: { blocked: "Blocked" },
      },
    });
    expect(stateStanding({ name: "Blocked", type: "unstarted" }, p)).toBe(
      "started",
    );
  });
});
