---
release:
  harness: minor
  hub: minor
---

### Changed

- The hosted Hub's fixed protected-path list, now one list for publishing and
  dashboard merges, no longer protects regular JavaScript, TypeScript, Vue or
  Svelte files in a `hooks/` folder below `src/` or `app/` (such as
  `apps/web/src/hooks/use-auth.ts`), so they no longer wait for approval.
  Every other `hooks/` folder, including those of plugins, agents and scripts,
  and git hook names, `.mjs` and `.cjs` files, executables, symbolic links and
  submodules in any of them stay protected, without regard to letter case.
  All files in agent and editor folders such as `.claude/`, `.codex/` and
  `.vscode/`, and more hook managers' files, are now protected too. **Consumer action:**
  advised at configuration. A repository whose hooks, agent settings or
  package scripts call a file in such a folder, or whose `core.hooksPath`
  points there, lists it in `pull_requests.publish.protected_paths` and
  `pull_requests.merge.protected_paths`.
