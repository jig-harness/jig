// Scope: the change areas of a pull request on its Work row: counted from the
// repository's own catalog at the comparison's base, bound to one head, kept
// apart from zero when unknown, and sent only to viewers that ask for them.
import { expect, test } from "bun:test";
import { validators } from "../../packages/protocol/src/contract/entry.ts";
import { changeAreasOf } from "../../packages/hub/src/adapters/viewer/change-area-row.ts";
import {
  type ChangeAreaGap,
  changeAreaFacts,
  declaration,
} from "../../packages/hub/src/core/change-areas.ts";
import { ok } from "../../packages/hub/src/core/outcome.ts";
import { readChangeAreas } from "../../packages/hub/src/intake/github-change-areas.ts";
import type {
  PageReader,
  PageRequest,
} from "../../packages/hub/src/intake/read.ts";
import { viewerRowFields } from "../../packages/hub/src/server/reply.ts";
import type { WorkItem } from "../../packages/hub/src/storage/index.ts";

const BASE = "b".repeat(40);
const HEAD = "a".repeat(40);
const MOVED = "c".repeat(40);
const REPOSITORY = {
  repositoryId: "12345",
  ownerId: "678",
  owner: "sample",
  name: "widgets",
};

const CATALOG = `
vocabularies:
  category: [library]
areas:
  hub:
    title: Hub
    category: library
    paths: ["packages/hub/**"]
    workspace: []
    impliedBy: []
    deployTier: none
    reviewRisk: high
  storage:
    title: Storage
    category: library
    paths: ["packages/hub/src/storage/**"]
    workspace: []
    impliedBy: []
    deployTier: none
    reviewRisk: high
  docs:
    title: Docs
    category: library
    paths: ["docs/**", "packages/hub/README.md"]
    workspace: []
    impliedBy: []
    deployTier: none
`;

const FILES = [
  { path: "packages/hub/src/storage/feed.ts", additions: 10, deletions: 4 },
  { path: "packages/hub/README.md", additions: 3, deletions: 1 },
  {
    path: "docs/moved.md",
    previousPath: "packages/hub/old.md",
    additions: 2,
    deletions: 2,
  },
];

test("a file in two high-risk areas counts once in the high-risk total", () => {
  expect(changeAreaFacts(declaration(CATALOG), FILES, BASE)).toEqual({
    state: "known",
    revision: BASE,
    areas: [
      { area: "hub", additions: 15, deletions: 7, highRisk: true },
      { area: "storage", additions: 10, deletions: 4, highRisk: true },
      { area: "docs", additions: 5, deletions: 3, highRisk: false },
    ],
    highRisk: { additions: 15, deletions: 7 },
  });
});

test("no files is zero areas, while a missing or invalid catalog is unknown", () => {
  expect(changeAreaFacts(declaration(CATALOG), [], BASE)).toEqual({
    state: "known",
    revision: BASE,
    areas: [],
    highRisk: { additions: 0, deletions: 0 },
  });
  expect(changeAreaFacts(declaration(null), FILES, BASE)).toEqual({
    state: "unknown",
    reason: "no-declaration",
  });
  expect(changeAreaFacts(declaration(undefined), FILES, BASE)).toEqual({
    state: "unknown",
    reason: "declaration-unread",
  });
  for (const invalid of [
    "areas: [",
    "areas: {}",
    "other: true",
    CATALOG.replace("reviewRisk: high", "reviewRisk: medium"),
    CATALOG.replace(
      'paths: ["docs/**", "packages/hub/README.md"]',
      "paths: []",
    ),
    CATALOG.replace('["packages/hub/**"]', '["packages/{hub"]'),
    `${CATALOG}  docs:\n    paths: ["x"]\n`,
  ])
    expect(changeAreaFacts(declaration(invalid), FILES, BASE)).toEqual({
      state: "unknown",
      reason: "invalid-declaration",
    });
});

const CONFIG = "drive:\n  change_areas_catalog: docs/areas.yaml\n";

/** A forge that answers each file read by the path after the commit. */
function pages(
  files: Readonly<Record<string, unknown>>,
  { repositoryId = REPOSITORY.repositoryId, errors = {} as object } = {},
) {
  const requests: PageRequest[] = [];
  const reader: PageReader = {
    startedAtMs: 1,
    authorityGeneration: 1,
    async page(request) {
      requests.push(request);
      const path = String(request.variables.file).split(":")[1] ?? "";
      const error = (errors as Record<string, unknown>)[path];
      return ok({
        authorityGeneration: 1,
        ...(error ? { errors: [error] } : {}),
        data: {
          repository: {
            databaseId: Number(repositoryId),
            owner: { databaseId: 678 },
            file: files[path] ?? null,
          },
        },
      });
    },
  };
  return { reader, requests };
}

const blob = (text: string, more: object = {}) => ({
  __typename: "Blob",
  isBinary: false,
  isTruncated: false,
  text,
  ...more,
});
const named = (catalog: unknown, config: unknown = blob(CONFIG)) => ({
  ".config/jig.yaml": config,
  "docs/areas.yaml": catalog,
});
const NOT_FOUND = { type: "NOT_FOUND", path: ["repository", "file"] };

test("the catalog that .config/jig.yaml names is read at the comparison's base commit", async () => {
  const comparison = { baseSha: BASE, files: FILES };
  const read = pages(named(blob(CATALOG)));
  const known = await readChangeAreas(read.reader, REPOSITORY, comparison);
  expect(known.state).toBe("known");
  expect(read.requests.map(({ variables }) => variables)).toEqual([
    { owner: "sample", name: "widgets", file: `${BASE}:.config/jig.yaml` },
    { owner: "sample", name: "widgets", file: `${BASE}:docs/areas.yaml` },
  ]);
  const config = (text: string) => named(blob(CATALOG), blob(text));
  const cases: [ReturnType<typeof pages>, ChangeAreaGap][] = [
    [pages(named(blob(CATALOG), null)), "no-declaration"],
    [pages(config("ci:\n  required_checks: [gates]\n")), "no-declaration"],
    [pages(named(null)), "no-declaration"],
    [
      pages(named(blob(CATALOG)), { errors: { "docs/areas.yaml": NOT_FOUND } }),
      "no-declaration",
    ],
    [
      pages(config("drive:\n  change_areas_catalog: /etc/areas.yaml\n")),
      "invalid-declaration",
    ],
    [
      pages(config("drive:\n  change_areas_catalog: ../areas.yaml\n")),
      "invalid-declaration",
    ],
    [pages(config("drive: [")), "invalid-declaration"],
    [pages(config("drive: true\n")), "invalid-declaration"],
    [
      pages(named(blob(CATALOG)), {
        errors: {
          "docs/areas.yaml": {
            type: "FORBIDDEN",
            path: ["repository", "file"],
          },
        },
      }),
      "declaration-unread",
    ],
    [pages(named(blob(CATALOG, { isTruncated: true }))), "declaration-unread"],
    [pages(named(blob(CATALOG, { isBinary: true }))), "declaration-unread"],
    [pages(named({ __typename: "Tree" })), "declaration-unread"],
    [
      pages(named(blob(CATALOG)), { repositoryId: "999" }),
      "declaration-unread",
    ],
  ];
  for (const [forge, reason] of cases)
    expect(await readChangeAreas(forge.reader, REPOSITORY, comparison)).toEqual(
      { state: "unknown", reason },
    );
  // A leading ./ names the same repository-relative path.
  const dotted = pages(
    config("drive:\n  change_areas_catalog: ./docs/areas.yaml\n"),
  );
  expect(
    (await readChangeAreas(dotted.reader, REPOSITORY, comparison)).state,
  ).toBe("known");
  const none = pages(named(blob(CATALOG)));
  expect(
    await readChangeAreas(none.reader, REPOSITORY, { baseSha: BASE }),
  ).toEqual({ state: "unknown", reason: "declaration-unread" });
  expect(none.requests).toHaveLength(0);
});

test("pulls against one base commit share a single read of its catalog", async () => {
  const cache = new Map();
  const read = pages(named(blob(CATALOG)));
  for (const files of [FILES, FILES.slice(1)])
    expect(
      (
        await readChangeAreas(
          read.reader,
          REPOSITORY,
          { baseSha: BASE, files },
          cache,
        )
      ).state,
    ).toBe("known");
  expect(read.requests).toHaveLength(2);
  await readChangeAreas(
    read.reader,
    REPOSITORY,
    { baseSha: MOVED, files: FILES },
    cache,
  );
  expect(read.requests).toHaveLength(4);
  const failing = pages(named(blob(CATALOG, { isTruncated: true })));
  for (let i = 0; i < 2; i += 1)
    await readChangeAreas(
      failing.reader,
      REPOSITORY,
      { baseSha: HEAD, files: FILES },
      cache,
    );
  expect(failing.requests).toHaveLength(4);
});

test("a glob whose pattern could backtrack on a long name is invalid", () => {
  const area = (glob: string) =>
    declaration(`areas:\n  a:\n    paths: ["${glob}"]\n`);
  for (const glob of [
    "src/*a*b",
    "**/x/**",
    "src/a**",
    "*a*a*a*b",
    "{a,aa}{a,aa}{a,aa}b",
    "src/{*.ts,*.js}",
  ])
    expect(changeAreaFacts(area(glob), FILES, BASE)).toEqual({
      state: "unknown",
      reason: "invalid-declaration",
    });
  for (const glob of ["**/*.ts", "packages/*/src/**", "docs/{a,b}.md", "*"])
    expect(changeAreaFacts(area(glob), FILES, BASE).state).toBe("known");
});

test("a catalog with more globs than the Hub matches against is invalid", () => {
  const areas = Array.from(
    { length: 5 },
    (_, i) =>
      `  a${i}:\n    paths: [${Array.from({ length: 205 }, (_, j) => `"d${i}/${j}/**"`).join(", ")}]\n`,
  ).join("");
  expect(changeAreaFacts(declaration(`areas:\n${areas}`), FILES, BASE)).toEqual(
    {
      state: "unknown",
      reason: "invalid-declaration",
    },
  );
  const fewer = areas.replaceAll(/, "d4\/\d+\/\*\*"/g, "");
  expect(
    changeAreaFacts(declaration(`areas:\n${fewer}`), FILES, BASE).state,
  ).toBe("known");
});

type Judged = Pick<WorkItem, "item" | "pullJudgment">;
const known = changeAreaFacts(declaration(CATALOG), FILES, BASE);

function work(
  headSha: string | null,
  changedFiles: unknown,
  kind = "pull",
): Judged {
  return {
    item: { kind, headSha },
    pullJudgment: { checkedAtMs: 1, reasons: [], checks: null, changedFiles },
  } as unknown as Judged;
}

test("a row shows the areas of its own head and says unknown for any other", () => {
  const files = { headSha: HEAD, baseSha: BASE, paths: [], files: FILES };
  const row = changeAreasOf(work(HEAD, { ...files, areas: known }));
  expect(row).toEqual({
    changeAreas: {
      headSha: HEAD,
      state: "known",
      revision: BASE,
      areas: [
        { area: "hub", additions: 15, deletions: 7, highRisk: true },
        { area: "storage", additions: 10, deletions: 4, highRisk: true },
        { area: "docs", additions: 5, deletions: 3, highRisk: false },
      ],
      highRiskAdditions: 15,
      highRiskDeletions: 7,
    },
  });
  const unknown = (
    headSha: string,
    reason: ChangeAreaGap | "files-unread",
  ) => ({ changeAreas: { headSha, state: "unknown" as const, reason } });
  // The head moved after the read: the old values are not shown.
  expect(changeAreasOf(work(MOVED, { ...files, areas: known }))).toEqual(
    unknown(MOVED, "files-unread"),
  );
  // A truncated or unread file list leaves no changed files at all.
  expect(changeAreasOf(work(HEAD, undefined))).toEqual(
    unknown(HEAD, "files-unread"),
  );
  // A read recorded before the Hub counted areas.
  expect(changeAreasOf(work(HEAD, files))).toEqual(
    unknown(HEAD, "declaration-unread"),
  );
  expect(
    changeAreasOf(
      work(HEAD, {
        ...files,
        areas: { state: "unknown", reason: "no-declaration" },
      }),
    ),
  ).toEqual(unknown(HEAD, "no-declaration"));
  expect(changeAreasOf(work(HEAD, files, "issue"))).toEqual({});
  expect(changeAreasOf(work(null, files))).toEqual({});
});

test("a viewer that does not ask for change areas gets rows its schema accepts", () => {
  const base = {
    workId: "pull:github.com:12345:7",
    repoId: "sample/widgets",
    state: "waiting",
    evidenceRevision: 1,
    updatedAtMs: 1,
  };
  const row = {
    ...base,
    ...changeAreasOf(
      work(HEAD, {
        headSha: HEAD,
        baseSha: BASE,
        paths: [],
        areas: known,
      }),
    ),
  };
  expect(validators.viewerRowUpdate(row)).toBe(true);
  const reply = (headers: object) =>
    viewerRowFields(
      {
        status: 200,
        message: { kind: "work.list", payload: { items: [row] } },
      } as unknown as Parameters<typeof viewerRowFields>[0],
      headers,
    );
  const [older] = (reply({}).message as { payload: { items: object[] } })
    .payload.items;
  expect(older).toEqual(base);
  const asking = {
    workTiming: true,
    workRunFacts: true,
    workAttemptContact: true,
    reviewOpenComments: true,
    workIdentity: true,
    workParentRef: true,
    pausedLane: true,
    followupWrites: true,
  };
  const [without] = (reply(asking).message as { payload: { items: object[] } })
    .payload.items;
  expect(without).toEqual(base);
  const [withAreas] = (
    reply({ ...asking, workChangeAreas: true }).message as {
      payload: { items: object[] };
    }
  ).payload.items;
  expect(withAreas).toEqual(row);
});

test("the contract keeps unknown apart from zero", () => {
  const row = {
    workId: "pull:github.com:12345:7",
    repoId: "sample/widgets",
    state: "waiting",
    evidenceRevision: 1,
    updatedAtMs: 1,
  };
  const valid = (changeAreas: object) =>
    validators.viewerRowUpdate({ ...row, changeAreas });
  const unknown = { headSha: HEAD, state: "unknown", reason: "no-declaration" };
  const known = {
    headSha: HEAD,
    state: "known",
    revision: BASE,
    areas: [],
    highRiskAdditions: 0,
    highRiskDeletions: 0,
  };
  expect(valid(unknown)).toBe(true);
  expect(valid(known)).toBe(true);
  expect(valid({ headSha: HEAD, state: "unknown" })).toBe(false);
  expect(valid({ ...unknown, highRiskAdditions: 0 })).toBe(false);
  expect(valid({ ...unknown, areas: [] })).toBe(false);
  const { revision: _revision, ...unrevised } = known;
  expect(valid(unrevised)).toBe(false);
  expect(valid({ ...known, reason: "no-declaration" })).toBe(false);
});
