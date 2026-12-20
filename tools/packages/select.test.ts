import { expect, test } from "bun:test";
import { workspace } from "./snapshot-fixture.ts";
import { keyId, selectEvidence, uncertainty } from "./select.ts";

const names = (packages: string[]) => packages.toSorted();
const CONSUMERS = ["harness", "hub", "app", "dispatcher", "integration"].map(
  (n) => `@jig/${n}`,
);

test("a protocol edit selects every consumer", () => {
  const selection = selectEvidence({
    base: workspace(),
    candidate: workspace(),
    changes: [{ path: "packages/protocol/schema/messages.json" }],
  });
  expect(selection.all).toBe(false);
  expect(names(selection.packages)).toEqual(
    names(["@jig/protocol", ...CONSUMERS]),
  );
  expect(selection.required.map(keyId)).toContain("@jig/dispatcher#replay");
});

test("the package manifests alone carry a protocol edit to every consumer", () => {
  const withoutEdges = () => {
    const snap = workspace();
    for (const area of Object.values(snap.areas)) area.impliedBy = [];
    return snap;
  };
  const selection = selectEvidence({
    base: withoutEdges(),
    candidate: withoutEdges(),
    changes: [{ path: "packages/protocol/schema/messages.json" }],
  });
  expect(names(selection.packages)).toEqual(
    names(["@jig/protocol", ...CONSUMERS]),
  );
});

test("an app-only edit selects the app and nothing else", () => {
  const selection = selectEvidence({
    base: workspace(),
    candidate: workspace(),
    changes: [{ path: "packages/app/src/display.ts" }],
  });
  expect(selection.packages).toEqual(["@jig/app"]);
  expect(selection.required.map(keyId)).toEqual([
    "@jig/app#typecheck",
    "@jig/app#build",
    "@jig/app#install-test",
  ]);
});

test("the old path of a move selects the package that lost the file", () => {
  const selection = selectEvidence({
    base: workspace(),
    candidate: workspace(),
    changes: [
      {
        path: "packages/hub/src/handler.ts",
        oldPath: "packages/dispatcher/src/handlers/route-work-order.ts",
      },
    ],
  });
  expect(names(selection.packages)).toEqual(["@jig/dispatcher", "@jig/hub"]);
});

test("a catalog edge selects a package the manifests do not link", () => {
  const candidate = workspace();
  const base = workspace();
  // The catalog says a hub change also affects the harness: the union keeps it.
  for (const snap of [base, candidate]) {
    const harness = snap.areas["package-harness"];
    if (harness) harness.impliedBy = ["package-hub"];
  }
  const selection = selectEvidence({
    base,
    candidate,
    changes: [{ path: "packages/hub/src/main.ts" }],
  });
  expect(names(selection.packages)).toEqual(["@jig/harness", "@jig/hub"]);
});

test("the union keeps what only the base said: a dependency dropped by the candidate", () => {
  const base = workspace();
  const candidate = workspace();
  const app = candidate.packages.find((p) => p.name === "@jig/app");
  if (app) app.deps = [];
  const selection = selectEvidence({
    base,
    candidate,
    changes: [{ path: "packages/protocol/schema/messages.json" }],
  });
  expect(selection.packages).toContain("@jig/app");
});

const uncertain: [string, Parameters<typeof selectEvidence>[0]][] = [
  [
    "no merge base",
    {
      base: undefined,
      candidate: workspace(),
      changes: undefined,
      unavailable: ["no merge base with origin/main"],
    },
  ],
  [
    "an unreadable base",
    {
      base: undefined,
      candidate: workspace(),
      changes: [{ path: "packages/app/src/main.ts" }],
    },
  ],
  [
    "a base that predates packages/",
    {
      base: { ...workspace(), packages: [] },
      candidate: workspace(),
      changes: [{ path: "packages/app/src/main.ts" }],
    },
  ],
  [
    "an unreadable candidate",
    {
      base: workspace(),
      candidate: undefined,
      changes: [{ path: "packages/app/src/main.ts" }],
    },
  ],
  [
    "unlistable changes",
    { base: workspace(), candidate: workspace(), changes: undefined },
  ],
  [
    "a root toolchain file",
    {
      base: workspace(),
      candidate: workspace(),
      changes: [{ path: "bun.lock" }],
    },
  ],
  [
    "a moved root toolchain file",
    {
      base: workspace(),
      candidate: workspace(),
      changes: [{ path: "mise.next.toml", oldPath: "mise.toml" }],
    },
  ],
  [
    "the change-area catalog",
    {
      base: workspace(),
      candidate: workspace(),
      changes: [{ path: ".config/change-areas.yaml" }],
    },
  ],
  [
    "the tool itself",
    {
      base: workspace(),
      candidate: workspace(),
      changes: [{ path: "tools/packages/select.ts" }],
    },
  ],
  [
    "a packages/ path no package owns",
    {
      base: workspace(),
      candidate: workspace(),
      changes: [{ path: "packages/orphan/index.ts" }],
    },
  ],
];

for (const [name, input] of uncertain)
  test(`uncertain scope selects everything: ${name}`, () => {
    const selection = selectEvidence(input);
    expect(uncertainty(input).length).toBeGreaterThan(0);
    expect(selection.all).toBe(true);
    expect(selection.reasons.length).toBeGreaterThan(0);
    if (input.candidate) {
      expect(names(selection.packages)).toEqual(
        names(["@jig/protocol", ...CONSUMERS]),
      );
      expect(selection.required.length).toBe(
        input.candidate.packages.flatMap((p) => p.tasks).length,
      );
    }
  });

test("a change outside packages/ that no area reaches selects nothing", () => {
  const selection = selectEvidence({
    base: workspace(),
    candidate: workspace(),
    changes: [{ path: "docs/guide.md" }],
  });
  expect(selection.all).toBe(false);
  expect(selection.packages).toEqual([]);
  expect(selection.required).toEqual([]);
});

test("renaming a package in place keeps the tasks the base owed", () => {
  const candidate = workspace();
  const dispatcher = candidate.packages.find(
    (p) => p.dir === "packages/dispatcher",
  );
  if (dispatcher) {
    dispatcher.name = "@jig/router";
    dispatcher.tasks = ["typecheck", "build", "install-test"];
  }
  const selection = selectEvidence({
    base: workspace(),
    candidate,
    changes: [{ path: "packages/dispatcher/package.json" }],
  });
  expect(selection.required.map(keyId)).toContain("@jig/router#replay");
});

test("a task retired with a reason is no longer owed; a thin reason keeps it", () => {
  const moved = (reason: string) => {
    const candidate = workspace();
    const dispatcher = candidate.packages.find(
      (p) => p.name === "@jig/dispatcher",
    );
    if (dispatcher) dispatcher.tasks = ["typecheck", "build", "install-test"];
    candidate.map.taskRetirements = [
      { package: "@jig/dispatcher", task: "replay", reason },
    ];
    return selectEvidence({
      base: workspace(),
      candidate,
      changes: [{ path: "packages/dispatcher/package.json" }],
    }).required.map(keyId);
  };
  expect(moved("the handler moved to the hub package")).not.toContain(
    "@jig/dispatcher#replay",
  );
  expect(moved("moved")).toContain("@jig/dispatcher#replay");
});

test("a change under a folder a package bundles selects that package and its dependents only", () => {
  const candidate = workspace();
  for (const area of Object.values(candidate.areas)) area.impliedBy = [];
  const harness = candidate.packages.find((p) => p.name === "@jig/harness");
  if (harness) harness.bundledSources = ["plugin/shared"];
  const selected = (path: string) =>
    selectEvidence({ base: workspace(), candidate, changes: [{ path }] })
      .packages;
  expect(selected("plugin/shared/proc.ts")).toContain("@jig/harness");
  expect(selected("plugin/shared/deep/inner.ts")).toContain("@jig/harness");
  expect(selected("plugin/shared-other/x.ts")).not.toContain("@jig/harness");
});

/** The tasks a candidate package owes in the stand-in workspace's selection of everything. */
const owedBy = (
  edit: (snap: ReturnType<typeof workspace>) => void,
  name: string,
) => {
  const candidate = workspace();
  edit(candidate);
  return selectEvidence({
    base: workspace(),
    candidate,
    changes: [],
    unavailable: ["test"],
  })
    .required.filter((k) => k.package === name)
    .map((k) => k.task)
    .sort();
};

const extra = (
  candidate: ReturnType<typeof workspace>,
  tasks: string[],
  name = "@jig/extra",
  dir = "packages/extra",
) => {
  candidate.packages.push({
    name,
    dir,
    deps: [],
    npmDeps: [],
    tasks: tasks as never,
    scripts: tasks,
  });
  candidate.map.lines.hub?.packages.push(name);
};

test("a package on a tagged line owes typecheck, build and install-test whatever its scripts define", () => {
  const all = ["build", "install-test", "typecheck"];
  expect(owedBy((c) => extra(c, ["build"]), "@jig/extra")).toEqual(all);
  expect(owedBy((c) => extra(c, []), "@jig/extra")).toEqual(all);
  // Renamed together with its directory: nothing links it to the base, the line still decides.
  expect(
    owedBy(
      (c) => extra(c, [], "@jig/renamed", "packages/renamed"),
      "@jig/renamed",
    ),
  ).toEqual(all);
});

test("an internal package owes typecheck; a justified task retirement lifts a task", () => {
  expect(
    owedBy((c) => {
      c.packages.push({
        name: "@jig/lib",
        dir: "packages/lib",
        deps: [],
        npmDeps: [],
        tasks: [],
        scripts: [],
      });
      c.map.lines.internal?.packages.push("@jig/lib");
    }, "@jig/lib"),
  ).toEqual(["typecheck"]);
  const retire = (reason: string) =>
    owedBy((c) => {
      extra(c, ["build"]);
      c.map.taskRetirements = [
        { package: "@jig/extra", task: "install-test", reason },
      ];
    }, "@jig/extra");
  expect(retire("it is a library the hub embeds")).toEqual([
    "build",
    "typecheck",
  ]);
  expect(retire("short")).toEqual(["build", "install-test", "typecheck"]);
});

test("the base package's release-line minimum is still owed after its line changes", () => {
  const base = workspace();
  const candidate = workspace();
  for (const snap of [base, candidate]) {
    const harness = snap.packages.find((p) => p.name === "@jig/harness");
    if (harness) {
      harness.tasks = ["typecheck"];
      harness.scripts = [];
    }
  }
  const line = candidate.map.lines.harness;
  if (line) line.tagPrefix = null;
  const selection = selectEvidence({
    base,
    candidate,
    changes: [],
    unavailable: ["test"],
  });
  expect(
    selection.required
      .filter((k) => k.package === "@jig/harness")
      .map((k) => k.task)
      .sort(),
  ).toEqual(["build", "install-test", "typecheck"]);
});

test("renaming a package in place keeps a base dependent whose candidate dropped the dependency", () => {
  const base = workspace();
  const candidate = workspace();
  const contract = candidate.packages.find(
    (p) => p.dir === "packages/protocol",
  );
  if (contract) contract.name = "@jig/contract";
  for (const p of candidate.packages) p.deps = [];
  for (const line of Object.values(candidate.map.lines))
    line.packages = line.packages.map((p) =>
      p === "@jig/protocol" ? "@jig/contract" : p,
    );
  const selection = selectEvidence({
    base,
    candidate,
    changes: [{ path: "packages/protocol/src/index.ts" }],
  });
  expect(selection.packages).toContain("@jig/contract");
  for (const name of CONSUMERS) expect(selection.packages).toContain(name);
});

test("only a null tag prefix makes a line internal", () => {
  expect(
    owedBy((c) => {
      c.packages.push({
        name: "@jig/extra",
        dir: "packages/extra",
        deps: [],
        npmDeps: [],
        tasks: [],
        scripts: [],
      });
      c.map.lines.extra = { tagPrefix: "", packages: ["@jig/extra"] };
    }, "@jig/extra"),
  ).toEqual(["build", "install-test", "typecheck"]);
});
