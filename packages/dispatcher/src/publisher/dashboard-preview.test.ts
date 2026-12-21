import { expect, test } from "bun:test";
import { previewOf, protectedPaths } from "./dashboard-preview.ts";

test("the approved digest binds the complete review, including the exact title and body", () => {
  const draft = {
    commit: "a".repeat(40),
    title: "Handle retries",
    body: "Wait before retrying",
    files: [
      ".github/workflows/test.yml",
      "src/hooks/check.ts",
      "src/retry.ts",
    ].map((path) => ({ path, change: "M" })),
  };
  const config =
    "pull_requests: { publish: { protected_paths: ['src/retry.ts'] } }";
  const first = previewOf(draft, config, "+sleep(ms)");
  expect(first?.protectedFiles).toEqual(draft.files.map(({ path }) => path));
  expect(first?.digest).not.toEqual(
    previewOf({ ...draft, body: "Push immediately" }, config, "+sleep(ms)")
      ?.digest,
  );
  expect(first?.digest).not.toEqual(
    previewOf(draft, config, "+push()")?.digest,
  );
  expect(previewOf(draft, undefined, "a".repeat(24_577))?.diff).toBeUndefined();
  expect(
    previewOf({ ...draft, files: Array(51).fill(draft.files[0]) }, config, ""),
  ).toBeUndefined();
  expect(previewOf(draft, "pull_requests: [", "")?.protectedFiles).toEqual(
    draft.files.map(({ path }) => path),
  );
  for (const cut of [{ title: "Fix \ud83d" }, { body: "Fix \ud83d" }])
    expect(previewOf({ ...draft, ...cut }, config, "")).toBeUndefined();
});

test("publishing protects only the fixed list when pull_requests.publish.protected_paths is absent", () => {
  const files = [
    ".github/workflows/gates.yml",
    ".config/jig.yaml",
    "CODEOWNERS",
    "docs/CODEOWNERS",
    "hooks/pre-commit",
    "plugin/hooks/post-tool.ts",
    ".githooks/pre-push",
    ".husky/pre-commit",
    ".lefthook/pre-commit/check.sh",
    "lefthook.yml",
    ".lefthook.yaml",
    ".pre-commit-config.yaml",
    "action.yml",
    "action.yaml",
    "plugin/skills/changelog/action.yml",
    "tools/local/action.yaml",
    ".gitmodules",
    "packages/hub/README.md",
    "packages/dispatcher/src/index.ts",
    "README.md",
  ].map((path) => ({ path }));
  const mergeOnlyConfig =
    "pull_requests:\n  merge:\n    protected_paths:\n      - packages/hub/**\n      - packages/dispatcher/**\n";
  expect(protectedPaths(files, mergeOnlyConfig)).toEqual([
    ".github/workflows/gates.yml",
    ".config/jig.yaml",
    "CODEOWNERS",
    "docs/CODEOWNERS",
    "hooks/pre-commit",
    "plugin/hooks/post-tool.ts",
    ".githooks/pre-push",
    ".husky/pre-commit",
    ".lefthook/pre-commit/check.sh",
    "lefthook.yml",
    ".lefthook.yaml",
    ".pre-commit-config.yaml",
    "action.yml",
    "action.yaml",
    "plugin/skills/changelog/action.yml",
    "tools/local/action.yaml",
    ".gitmodules",
  ]);
  expect(
    protectedPaths([{ path: "packages/hub/README.md" }], "gates: {}\n"),
  ).toEqual([]);
  expect(
    protectedPaths(
      [{ path: "packages/hub/README.md" }],
      "pull_requests: { publish: {} }\n",
    ),
  ).toEqual([]);
  expect(
    protectedPaths(
      [{ path: "packages/hub/README.md" }],
      "pull_requests: { instructions: docs/pr-instructions.md }\n",
    ),
  ).toEqual([]);
  expect(
    protectedPaths([{ path: "vendor/sub", link: true }], mergeOnlyConfig),
  ).toEqual(["vendor/sub"]);
});

test("each file from which Lefthook or an agent runs commands in a checkout is protected", () => {
  const files = [
    "lefthook.toml",
    "lefthook.json",
    ".lefthook.jsonc",
    "lefthook-local.yml",
    ".lefthook-local.yaml",
    ".claude/settings.json",
    ".claude/settings.local.json",
    "apps/web/.claude/settings.json",
    ".codex/config.toml",
    ".codex/hooks.json",
    ".mcp.json",
  ];
  const others = [
    ".claude/skills/a/SKILL.md",
    "docs/lefthook.md",
    "settings.json",
  ];
  expect(
    protectedPaths(
      [...files, ...others].map((path) => ({ path })),
      "gates: {}\n",
    ),
  ).toEqual(files);
});

test("malformed or missing publish policy protects every changed file", () => {
  const files = [{ path: "README.md" }, { path: "src/app.ts" }];
  for (const bad of [
    undefined,
    "",
    "# comments only\n",
    "pull_requests: [\n",
    "pull_requests: null\n",
    "pull_requests: []\n",
    "pull_requests: { publish: null }\n",
    "pull_requests: { publish: [] }\n",
    "pull_requests: { publish: { protected_paths: null } }\n",
    "pull_requests: { publish: { protected_paths: README.md } }\n",
    "pull_requests: { publish: { protected_paths: [''] } }\n",
    "pull_requests: { publish: { protected_paths: ['   '] } }\n",
    "pull_requests: { publish: { protected_paths: ['!!README.md'] } }\n",
    "pull_requests: { pubish: { protected_paths: ['src/**'] } }\n",
    "pull_requests: { publish: { protected_path: ['src/**'] } }\n",
    "pull_requests: { publish: { protected_paths: ['[unclosed'] } }\n",
    "pull_requests: { publish: { protected_paths: ['{a,b'] } }\n",
    "pull_requests: { publish: { protected_paths: ['a,b}'] } }\n",
    "pull_requests: { publish: { protected_paths: ['[z-a]'] } }\n",
    "pull_requests: { publish: { protected_paths: ['[]'] } }\n",
  ]) {
    expect(protectedPaths(files, bad)).toEqual(["README.md", "src/app.ts"]);
  }
});

test("a reply-only round binds replies and its pull request comparison", () => {
  const content = {
    commit: "a".repeat(40),
    title: "Review round",
    body: "",
    files: [],
  };
  const reply = {
    threadId: "PRRT_sample",
    threadRevision: 1,
    body: "Answered.",
    resolve: false,
  };
  const round = {
    prNumber: 41,
    headSha: content.commit,
    baseSha: "b".repeat(40),
    baseBranch: "release",
    replies: [reply],
  };
  const review = (input: typeof round) =>
    previewOf(content, undefined, undefined, input);
  expect(review(round)?.round).toEqual(round);
  expect(
    review({
      ...round,
      replies: [
        {
          ...reply,
          body: `${"x".repeat(16_384)}\n\n<!-- jig:reply ${"1".repeat(32)} -->`,
        },
      ],
    })?.round,
  ).toBeDefined();
  expect(review(round)?.digest).not.toEqual(
    review({ ...round, baseSha: "c".repeat(40) })?.digest,
  );
  expect(review(round)?.digest).not.toEqual(
    review({ ...round, replies: [{ ...reply, body: "Changed." }] })?.digest,
  );
});

test("publication exclusions apply only to ordinary paths outside the fixed list", () => {
  const policy = `pull_requests:
  publish:
    protected_paths: ["**", "!**/*.md", "!**/CODEOWNERS"]`;
  expect(
    protectedPaths(
      [
        { path: "packages/hub/README.md" },
        { path: "packages/front/nested/guide.md" },
        { path: "packages/dispatcher/hooks/guide.md" },
        { path: ".github/guide.md" },
        { path: ".config/guide.md" },
        { path: "CODEOWNERS" },
        { path: "packages/hub/link.md", link: true },
        { path: "packages/front/odd\nname.md" },
        { path: "packages/hub/src/index.ts" },
      ],
      policy,
    ),
  ).toEqual([
    "packages/dispatcher/hooks/guide.md",
    ".github/guide.md",
    ".config/guide.md",
    "CODEOWNERS",
    "packages/hub/link.md",
    "packages/front/odd\nname.md",
    "packages/hub/src/index.ts",
  ]);
});
