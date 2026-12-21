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

interface PathCase {
  readonly path: string;
  readonly expected: boolean;
  readonly why: string;
}

const PATH_TABLE: readonly PathCase[] = [
  // Forge, repo config, and automation files (including letter case)
  { path: ".github/workflows/ci.yml", expected: true, why: "GitHub workflow" },
  {
    path: ".GITHUB/Workflows/CI.yml",
    expected: true,
    why: "GitHub workflow uppercase",
  },
  { path: ".github", expected: true, why: "root .github entry" },
  { path: ".config/jig.yaml", expected: true, why: "repo config" },
  { path: ".CONFIG/Jig.YAML", expected: true, why: "repo config uppercase" },
  { path: "CODEOWNERS", expected: true, why: "root CODEOWNERS" },
  {
    path: "docs/codeowners",
    expected: true,
    why: "nested lowercase CODEOWNERS",
  },
  { path: "action.yml", expected: true, why: "root GitHub action" },
  {
    path: "tools/local/ACTION.YAML",
    expected: true,
    why: "nested uppercase action",
  },
  { path: ".gitmodules", expected: true, why: "root gitmodules" },
  {
    path: "sub/.GitModules",
    expected: true,
    why: "nested mixed-case gitmodules",
  },
  { path: ".mcp.json", expected: true, why: "root MCP config" },
  {
    path: "apps/web/.MCP.JSON",
    expected: true,
    why: "nested uppercase MCP config",
  },

  // Git hooks and hook managers (including letter case)
  { path: ".git/hooks/pre-commit", expected: true, why: ".git/hooks" },
  {
    path: ".GIT/HOOKS/pre-commit",
    expected: true,
    why: ".git/hooks uppercase",
  },
  {
    path: "sub/.git/hooks/post-checkout",
    expected: true,
    why: "nested .git/hooks",
  },
  { path: ".githooks/pre-push", expected: true, why: ".githooks" },
  { path: ".GitHooks/pre-commit", expected: true, why: ".githooks mixed case" },
  { path: "sub/.githooks/run.sh", expected: true, why: "nested .githooks" },
  { path: "git-hooks/pre-commit", expected: true, why: "git-hooks folder" },
  { path: "githooks/pre-push", expected: true, why: "githooks folder" },
  { path: ".husky/pre-commit", expected: true, why: ".husky" },
  { path: ".HUSKY/pre-push", expected: true, why: ".husky uppercase" },
  { path: "apps/web/.husky/commit-msg", expected: true, why: "nested .husky" },
  { path: ".huskyrc.json", expected: true, why: "husky v4 config" },
  { path: ".huskyrc-local", expected: true, why: "husky v4 local config" },
  { path: ".HUSKYRC", expected: true, why: "husky v4 config uppercase" },
  {
    path: ".lefthook/pre-commit/check.sh",
    expected: true,
    why: ".lefthook dir",
  },
  {
    path: ".lefthook-local/pre-push/check.sh",
    expected: true,
    why: ".lefthook-local dir",
  },
  { path: "lefthook.yml", expected: true, why: "lefthook config" },
  { path: ".LEFTHOOK.YAML", expected: true, why: "lefthook config uppercase" },
  {
    path: "apps/web/lefthook-local.toml",
    expected: true,
    why: "nested lefthook local",
  },
  { path: ".lefthook.jsonc", expected: true, why: "lefthook jsonc" },
  {
    path: ".pre-commit-config.yaml",
    expected: true,
    why: "pre-commit config yaml",
  },
  {
    path: ".PRE-COMMIT-CONFIG.YML",
    expected: true,
    why: "pre-commit config yml uppercase",
  },
  {
    path: ".pre-commit-hooks.yaml",
    expected: true,
    why: "pre-commit hooks manifest",
  },
  {
    path: "sub/.pre-commit-config.yml",
    expected: true,
    why: "nested pre-commit config",
  },
  { path: ".overcommit.yml", expected: true, why: "overcommit config" },
  { path: ".rusty-hook.toml", expected: true, why: "rusty-hook config" },
  {
    path: ".cargo-husky/hooks/pre-commit",
    expected: true,
    why: "cargo-husky hooks",
  },
  {
    path: ".simple-git-hooks.json",
    expected: true,
    why: "simple-git-hooks config",
  },

  // Agent and editor folders and hook manifests (including letter case)
  { path: ".claude/settings.json", expected: true, why: ".claude settings" },
  {
    path: ".claude/settings.local.json",
    expected: true,
    why: ".claude local settings",
  },
  { path: ".claude/hooks/run.sh", expected: true, why: ".claude hooks" },
  {
    path: ".claude/skills/a/SKILL.md",
    expected: true,
    why: "any file under .claude/**",
  },
  {
    path: "apps/web/.CLAUDE/settings.json",
    expected: true,
    why: "nested uppercase .claude",
  },
  {
    path: ".claude-plugin/plugin.json",
    expected: true,
    why: "Claude plugin manifest",
  },
  { path: ".codex/config.toml", expected: true, why: ".codex config" },
  { path: ".codex/hooks.json", expected: true, why: ".codex hooks.json" },
  { path: ".codex/hooks/run.sh", expected: true, why: ".codex hooks" },
  {
    path: ".CODEX/skills/a/SKILL.md",
    expected: true,
    why: "any file under .codex/**",
  },
  {
    path: ".codex-plugin/plugin.json",
    expected: true,
    why: "Codex plugin manifest",
  },
  { path: ".cursor/hooks.json", expected: true, why: ".cursor hooks.json" },
  { path: ".cursor/hooks/run.sh", expected: true, why: ".cursor hooks" },
  { path: ".Cursor/mcp.json", expected: true, why: ".cursor mixed case" },
  { path: ".gemini/settings.json", expected: true, why: ".gemini settings" },
  { path: ".gemini/hooks/check.sh", expected: true, why: ".gemini hooks" },
  { path: ".agents/hooks/run.sh", expected: true, why: ".agents hooks" },
  { path: ".agent/workflows/run.md", expected: true, why: ".agent folder" },
  { path: ".opencode/plugin/hook.ts", expected: true, why: ".opencode folder" },
  { path: "opencode.json", expected: true, why: "opencode config" },
  {
    path: "apps/web/OpenCode.jsonc",
    expected: true,
    why: "nested mixed-case opencode config",
  },
  { path: ".windsurf/hooks.json", expected: true, why: ".windsurf folder" },
  { path: ".cline/hooks/run.sh", expected: true, why: ".cline folder" },
  {
    path: ".clinerules/hooks/run.sh",
    expected: true,
    why: ".clinerules folder",
  },
  { path: ".kiro/hooks/lint.json", expected: true, why: ".kiro folder" },
  { path: ".roo/mcp.json", expected: true, why: ".roo folder" },
  { path: ".kilocode/rules.md", expected: true, why: ".kilocode folder" },
  { path: ".continue/config.yaml", expected: true, why: ".continue folder" },
  { path: ".copilot/hooks/run.sh", expected: true, why: ".copilot folder" },
  { path: ".amazonq/rules/a.md", expected: true, why: ".amazonq folder" },
  { path: ".aider/config.yml", expected: true, why: ".aider folder" },
  { path: ".amp/settings.json", expected: true, why: ".amp folder" },
  { path: ".factory/hooks/run.sh", expected: true, why: ".factory folder" },
  { path: ".goose/config.yaml", expected: true, why: ".goose folder" },
  { path: ".junie/guidelines.md", expected: true, why: ".junie folder" },
  { path: ".trae/rules.md", expected: true, why: ".trae folder" },
  { path: ".augment/settings.json", expected: true, why: ".augment folder" },
  { path: ".antigravity/rules.md", expected: true, why: ".antigravity folder" },
  { path: ".vscode/tasks.json", expected: true, why: ".vscode tasks" },
  { path: ".vscode/mcp.json", expected: true, why: ".vscode mcp" },
  { path: "plugin/hooks.json", expected: true, why: "plugin hooks.json" },

  // Root, plugin, scripts, and non-source hooks/ directories
  { path: "hooks/pre-commit", expected: true, why: "root hooks/" },
  { path: "HOOKS/run.ts", expected: true, why: "root HOOKS/ uppercase" },
  { path: "plugin/hooks/post-tool.ts", expected: true, why: "plugin hooks/" },
  {
    path: "PLUGIN/HOOKS/post-tool.ts",
    expected: true,
    why: "plugin hooks/ uppercase",
  },
  {
    path: "plugins/my-plugin/hooks/run.sh",
    expected: true,
    why: "plugins/*/hooks/",
  },
  {
    path: "plugin/src/hooks/pre-tool.ts",
    expected: true,
    why: "hooks under plugin/src/",
  },
  {
    path: "plugins/foo/src/hooks/useTool.ts",
    expected: true,
    why: "hooks under plugins/*/src/",
  },
  { path: "scripts/hooks/pre-push", expected: true, why: "scripts/hooks/" },
  {
    path: "SCRIPTS/HOOKS/check.sh",
    expected: true,
    why: "scripts/hooks/ uppercase",
  },
  {
    path: "tools/scripts/hooks/run.sh",
    expected: true,
    why: "nested scripts/hooks/",
  },
  {
    path: "scripts/src/hooks/check.ts",
    expected: true,
    why: "hooks under scripts/src/",
  },
  {
    path: "src/scripts/hooks/check.ts",
    expected: true,
    why: "src/scripts/hooks/",
  },
  {
    path: "packages/dispatcher/hooks/guide.md",
    expected: true,
    why: "package root hooks/ outside src/",
  },
  {
    path: "packages/hub/hooks/guide.md",
    expected: true,
    why: "hub package root hooks/",
  },
  { path: "tools/hooks/check.ts", expected: true, why: "tools/hooks/" },
  { path: "ci/hooks/lint.sh", expected: true, why: "ci/hooks/" },
  {
    path: "lib/hooks/check.ts",
    expected: true,
    why: "lib/hooks/ outside src/ or app/",
  },
  {
    path: "hooks/src/hooks/useAuth.ts",
    expected: true,
    why: "root hooks/ above src/hooks/",
  },

  // Dangerous entries inside src/hooks/ or app/hooks/ stay protected
  {
    path: "src/hooks",
    expected: true,
    why: "bare leaf named hooks under src/",
  },
  {
    path: "app/hooks",
    expected: true,
    why: "bare leaf named hooks under app/",
  },
  { path: "hooks", expected: true, why: "bare leaf named hooks at root" },
  {
    path: "src/hooks/pre-commit",
    expected: true,
    why: "git hook filename in src/hooks/",
  },
  {
    path: "app/hooks/post-checkout",
    expected: true,
    why: "git hook filename in app/hooks/",
  },
  {
    path: "apps/web/src/hooks/PRE-PUSH",
    expected: true,
    why: "uppercase git hook filename in src/hooks/",
  },
  {
    path: "src/hooks/check.sh",
    expected: true,
    why: "shell script in src/hooks/",
  },
  {
    path: "app/hooks/install.ps1",
    expected: true,
    why: "PowerShell script in app/hooks/",
  },
  {
    path: "packages/app/hooks/run.sh",
    expected: true,
    why: "shell script in packages/app/hooks/",
  },
  {
    path: "src/hooks/hooks.json",
    expected: true,
    why: "hooks.json inside src/hooks/",
  },
  {
    path: "src/hooks/action.yml",
    expected: true,
    why: "action.yml inside src/hooks/",
  },
  {
    path: "src/hooks/CODEOWNERS",
    expected: true,
    why: "CODEOWNERS inside src/hooks/",
  },
  {
    path: "src/hooks/lefthook.yml",
    expected: true,
    why: "lefthook.yml inside src/hooks/",
  },
  {
    path: "src/hooks/.pre-commit-config.yaml",
    expected: true,
    why: "pre-commit config inside src/hooks/",
  },
  {
    path: "src/hooks/.mcp.json",
    expected: true,
    why: ".mcp.json inside src/hooks/",
  },
  {
    path: "src/hooks/.claude/settings.json",
    expected: true,
    why: ".claude inside src/hooks/",
  },
  {
    path: "src/.hidden/hooks/useAuth.ts",
    expected: true,
    why: "hidden dir between src/ and hooks/",
  },
  {
    path: ".hidden/src/hooks/useAuth.ts",
    expected: true,
    why: "hidden dir above src/hooks/",
  },
  {
    path: "src/hooks/.hidden/useAuth.ts",
    expected: true,
    why: "hidden dir inside src/hooks/",
  },

  // Ordinary source folders below src/ or app/ are NOT protected
  {
    path: "src/hooks/useAuth.ts",
    expected: false,
    why: "React hook under src/hooks/",
  },
  {
    path: "src/hooks/auth/useSession.tsx",
    expected: false,
    why: "nested React hook under src/hooks/",
  },
  {
    path: "src/features/billing/hooks/useInvoice.ts",
    expected: false,
    why: "feature hook under src/",
  },
  {
    path: "app/hooks/useUser.ts",
    expected: false,
    why: "hook under app/hooks/",
  },
  {
    path: "app/(dashboard)/hooks/useTable.ts",
    expected: false,
    why: "Next.js route group under app/",
  },
  {
    path: "app/[id]/hooks/useItem.ts",
    expected: false,
    why: "Next.js dynamic segment under app/",
  },
  {
    path: "apps/web/src/hooks/useAuth.ts",
    expected: false,
    why: "monorepo app src/hooks/",
  },
  {
    path: "apps/web/app/hooks/useAuth.ts",
    expected: false,
    why: "monorepo app app/hooks/",
  },
  {
    path: "packages/ui/src/hooks/useDebounce.ts",
    expected: false,
    why: "monorepo package src/hooks/",
  },
  {
    path: "packages/web/app/hooks/useRoute.ts",
    expected: false,
    why: "monorepo package app/hooks/",
  },
  {
    path: "frontend/src/hooks/useTheme.ts",
    expected: false,
    why: "frontend src/hooks/",
  },
  {
    path: "Src/Hooks/useAuth.ts",
    expected: false,
    why: "PascalCase Src/Hooks/",
  },
  {
    path: "src/Hooks/useAuth.ts",
    expected: false,
    why: "mixed-case src/Hooks/",
  },
  {
    path: "APP/HOOKS/useUser.ts",
    expected: false,
    why: "uppercase APP/HOOKS/",
  },

  // Ordinary non-hook files
  { path: "src/hooks.ts", expected: false, why: "regular file named hooks.ts" },
  { path: "src/my-hooks/useAuth.ts", expected: false, why: "non-hooks folder" },
  {
    path: "docs/lefthook.md",
    expected: false,
    why: "documentation about lefthook",
  },
  { path: "settings.json", expected: false, why: "ordinary settings.json" },
  { path: "README.md", expected: false, why: "ordinary README" },
];

test.each(PATH_TABLE)(
  "$path -> protected=$expected ($why)",
  ({ path, expected }) => {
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
  },
);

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
  const rootHook = "hooks/pre-commit";
  const normal = "src/widget.ts";
  const compared = [
    regularHook,
    appHook,
    symlinkHook,
    submoduleHook,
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
  ]);
  const after = new Map<string, string>([
    [regularHook, "100644"],
    [appHook, "100644"],
    [symlinkHook, "120000"],
    [submoduleHook, "160000"],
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
  ).toEqual([submoduleHook, rootHook, symlinkHook].sort());
});
