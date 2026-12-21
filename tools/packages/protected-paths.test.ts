// Scope: shared fixed protected-path rules across the publisher and the Hub's
// merge controls — verifying both protected and unprotected paths, letter case,
// symlinks/submodules, and full agreement between both evaluators.
import { expect, test } from "bun:test";
import { protectedPaths as publisherProtectedPaths } from "../../packages/dispatcher/src/publisher/dashboard-preview.ts";
import {
  exceptionCandidates,
  regularPaths,
} from "../../packages/hub/src/intake/github-changed-files.ts";
import { protectedPaths as mergeProtectedPaths } from "../../packages/hub/src/work/merge-controls.ts";

const OPEN_PUBLISH_CONFIG = "gates: {}\n";

/** [path, protected] for a regular file; both evaluators must agree. */
const PATH_TABLE: readonly (readonly [string, boolean])[] = [
  // Forge, repo config, and automation files (including letter case)
  [".github/workflows/ci.yml", true],
  [".GITHUB/Workflows/CI.yml", true],
  [".github", true],
  [".config/jig.yaml", true],
  [".CONFIG/Jig.YAML", true],
  ["CODEOWNERS", true],
  ["docs/codeowners", true],
  ["action.yml", true],
  ["tools/local/ACTION.YAML", true],
  [".gitmodules", true],
  ["sub/.GitModules", true],
  [".mcp.json", true],
  ["apps/web/.MCP.JSON", true],
  // Git hooks and hook managers (including letter case)
  [".git/hooks/pre-commit", true],
  [".GIT/HOOKS/pre-commit", true],
  ["sub/.git/hooks/post-checkout", true],
  [".githooks/pre-push", true],
  [".GitHooks/pre-commit", true],
  ["sub/.githooks/run.sh", true],
  ["git-hooks/pre-commit", true],
  ["githooks/pre-push", true],
  [".husky/pre-commit", true],
  [".HUSKY/pre-push", true],
  ["apps/web/.husky/commit-msg", true],
  [".huskyrc.json", true],
  [".huskyrc-local", true],
  [".HUSKYRC", true],
  [".lefthook/pre-commit/check.sh", true],
  [".lefthook-local/pre-push/check.sh", true],
  ["lefthook.yml", true],
  [".LEFTHOOK.YAML", true],
  ["apps/web/lefthook-local.toml", true],
  [".lefthook.jsonc", true],
  [".pre-commit-config.yaml", true],
  [".PRE-COMMIT-CONFIG.YML", true],
  [".pre-commit-hooks.yaml", true],
  ["sub/.pre-commit-config.yml", true],
  [".overcommit.yml", true],
  [".rusty-hook.toml", true],
  [".cargo-husky/hooks/pre-commit", true],
  [".simple-git-hooks.json", true],
  // Agent and editor folders and hook manifests (including letter case)
  [".claude/settings.json", true],
  [".claude/settings.local.json", true],
  [".claude/hooks/run.sh", true],
  [".claude/skills/a/SKILL.md", true],
  ["apps/web/.CLAUDE/settings.json", true],
  [".claude-plugin/plugin.json", true],
  [".codex/config.toml", true],
  [".codex/hooks.json", true],
  [".codex/hooks/run.sh", true],
  [".CODEX/skills/a/SKILL.md", true],
  [".codex-plugin/plugin.json", true],
  [".cursor/hooks.json", true],
  [".cursor/hooks/run.sh", true],
  [".Cursor/mcp.json", true],
  [".gemini/settings.json", true],
  [".gemini/hooks/check.sh", true],
  [".agents/hooks/run.sh", true],
  [".agent/workflows/run.md", true],
  [".opencode/plugin/hook.ts", true],
  ["opencode.json", true],
  ["apps/web/OpenCode.jsonc", true],
  [".windsurf/hooks.json", true],
  [".cline/hooks/run.sh", true],
  [".clinerules/hooks/run.sh", true],
  [".kiro/hooks/lint.json", true],
  [".roo/mcp.json", true],
  [".kilocode/rules.md", true],
  [".continue/config.yaml", true],
  [".copilot/hooks/run.sh", true],
  [".amazonq/rules/a.md", true],
  [".aider/config.yml", true],
  [".amp/settings.json", true],
  [".factory/hooks/run.sh", true],
  [".goose/config.yaml", true],
  [".junie/guidelines.md", true],
  [".trae/rules.md", true],
  [".augment/settings.json", true],
  [".antigravity/rules.md", true],
  [".vscode/tasks.json", true],
  [".vscode/mcp.json", true],
  ["plugin/hooks.json", true],
  // Root, plugin, scripts, and non-source hooks/ directories
  ["hooks/pre-commit", true],
  ["HOOKS/run.ts", true],
  ["plugin/hooks/post-tool.ts", true],
  ["PLUGIN/HOOKS/post-tool.ts", true],
  ["plugins/my-plugin/hooks/run.sh", true],
  ["plugin/src/hooks/pre-tool.ts", true],
  ["plugins/foo/src/hooks/useTool.ts", true],
  ["scripts/hooks/pre-push", true],
  ["SCRIPTS/HOOKS/check.sh", true],
  ["tools/scripts/hooks/run.sh", true],
  ["scripts/src/hooks/check.ts", true],
  ["src/scripts/hooks/check.ts", true],
  ["packages/dispatcher/hooks/guide.md", true],
  ["packages/hub/hooks/guide.md", true],
  ["tools/hooks/check.ts", true],
  ["ci/hooks/lint.sh", true],
  ["lib/hooks/check.ts", true],
  ["hooks/src/hooks/useAuth.ts", true],
  // Dangerous entries inside src/hooks/ or app/hooks/ stay protected
  ["src/hooks", true],
  ["app/hooks", true],
  ["hooks", true],
  ["src/hooks/pre-commit", true],
  ["app/hooks/post-checkout", true],
  ["apps/web/src/hooks/PRE-PUSH", true],
  ["src/hooks/check.sh", true],
  ["app/hooks/install.ps1", true],
  ["packages/app/hooks/run.sh", true],
  ["src/hooks/hooks.json", true],
  ["src/hooks/action.yml", true],
  ["src/hooks/CODEOWNERS", true],
  ["src/hooks/lefthook.yml", true],
  ["src/hooks/.pre-commit-config.yaml", true],
  ["src/hooks/.mcp.json", true],
  ["src/hooks/.claude/settings.json", true],
  ["src/.hidden/hooks/useAuth.ts", true],
  [".hidden/src/hooks/useAuth.ts", true],
  ["src/hooks/.hidden/useAuth.ts", true],
  // Ordinary source folders below src/ or app/ are NOT protected
  ["src/hooks/useAuth.ts", false],
  ["src/hooks/auth/useSession.tsx", false],
  ["src/features/billing/hooks/useInvoice.ts", false],
  ["app/hooks/useUser.ts", false],
  ["app/(dashboard)/hooks/useTable.ts", false],
  ["app/[id]/hooks/useItem.ts", false],
  ["apps/web/src/hooks/useAuth.ts", false],
  ["apps/web/app/hooks/useAuth.ts", false],
  ["packages/ui/src/hooks/useDebounce.ts", false],
  ["packages/web/app/hooks/useRoute.ts", false],
  ["frontend/src/hooks/useTheme.ts", false],
  ["Src/Hooks/useAuth.ts", false],
  ["src/Hooks/useAuth.ts", false],
  ["APP/HOOKS/useUser.ts", false],
  // Ordinary non-hook files
  ["src/hooks.ts", false],
  ["src/my-hooks/useAuth.ts", false],
  ["docs/lefthook.md", false],
  ["settings.json", false],
  ["README.md", false],
  // Files git or a hook manager can run from a hooks folder named by core.hooksPath
  ["src/hooks/pre-commit.exe", true],
  ["src/hooks/pre-commit.", true],
  ["src/hooks/run", true],
  ["src/hooks/check.py", true],
  ["src/hooks/pre-commit/check.ts", true],
  ["app/hooks/post-merge/sync.mjs", true],
  ["src/hooks/postinstall.mjs", true],
  ["src/hooks/setup.cts", true],
  // Folders of plugins and agents, whatever their full name
  ["src/my-plugin/hooks/run.ts", true],
  ["packages/Jig-Plugins/src/hooks/run.ts", true],
  ["src/extensions/x/hooks/run.js", true],
  ["src/claude/hooks/guard.ts", true],
  ["src/hooks/use-upcoming-disposals.tsx", false],
  ["src/hooks/__tests__/useAuth.test.ts", false],
];

test.each(PATH_TABLE)("%s -> protected=%p", (path, expected) => {
  const pub = publisherProtectedPaths([{ path }], OPEN_PUBLISH_CONFIG);
  const merge = mergeProtectedPaths({
    paths: [path],
    regularPaths: [path],
    protectedGlobs: [],
    checkRequired: false,
  });
  expect(pub).toEqual(expected ? [path] : []);
  expect(merge?.paths).toEqual(expected ? [path] : []);
  expect(merge?.paths).toEqual(pub);
});

test("symlinks and submodules inside src/hooks and app/hooks stay protected in both publisher and merge controls", () => {
  const sourceHooks = [
    "src/hooks/useAuth.ts",
    "app/hooks/useUser.ts",
    "apps/web/src/hooks/useAuth.ts",
    "Src/Hooks/useAuth.ts",
  ];
  for (const path of sourceHooks) {
    // Publisher marks symlinks and submodules with `link: true`.
    expect(
      publisherProtectedPaths([{ path, link: true }], OPEN_PUBLISH_CONFIG),
    ).toEqual([path]);
    // Hub merge controls protect source-hook paths whenever regular-file evidence is absent.
    expect(
      mergeProtectedPaths({
        paths: [path],
        protectedGlobs: [],
        checkRequired: false,
      })?.paths,
    ).toEqual([path]);
    expect(
      mergeProtectedPaths({
        paths: [path],
        regularPaths: [],
        protectedGlobs: [],
        checkRequired: false,
      })?.paths,
    ).toEqual([path]);
  }
});

test("GitHub file-mode checks select ordinary src/hooks and app/hooks paths and reject symlinks and submodules", () => {
  const regularHook = "src/hooks/useAuth.ts";
  const appHook = "app/(dashboard)/hooks/useTable.ts";
  const symlinkHook = "src/hooks/useLink.ts";
  const submoduleHook = "app/hooks/useSub.ts";
  const executableHook = "src/hooks/guard.ts";
  const rootHook = "hooks/pre-commit";
  const normal = "src/widget.ts";
  const compared = [
    regularHook,
    appHook,
    symlinkHook,
    submoduleHook,
    executableHook,
    rootHook,
    normal,
  ].map((path) => ({
    status: "added",
    path,
    additions: 1,
    deletions: 0,
  }));
  const candidates = exceptionCandidates(compared, []);
  expect(candidates.map(({ path }) => path)).toEqual([
    regularHook,
    appHook,
    symlinkHook,
    submoduleHook,
    executableHook,
  ]);
  const after = new Map<string, string>([
    [regularHook, "100644"],
    [appHook, "100644"],
    [symlinkHook, "120000"],
    [submoduleHook, "160000"],
    [executableHook, "100755"],
    [rootHook, "100644"],
    [normal, "100644"],
  ]);
  const verified = regularPaths(candidates, new Map(), after);
  expect(verified).toEqual([regularHook, appHook]);
  expect(
    mergeProtectedPaths({
      paths: compared.map(({ path }) => path),
      regularPaths: verified,
      protectedGlobs: [],
      checkRequired: false,
    })?.paths,
  ).toEqual([submoduleHook, executableHook, rootHook, symlinkHook].sort());
});
