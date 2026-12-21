---
release: minor
---

### Changed

- Narrowed the hosted Hub's shared fixed protected-path list (used by both the
  publisher and dashboard merge controls) so ordinary regular source files in
  `hooks/` folders below `src/` or `app/` (such as `src/hooks/useAuth.ts` or
  `apps/web/app/hooks/useSession.tsx`) no longer wait for manual approval,
  while continuing to protect git hooks, hook managers, agent and editor
  folders (`.claude/**`, `.codex/**`, `.cursor/**`, `.gemini/**`, `.agents/**`,
  and peers), root, plugin, and `scripts/` `hooks/` folders, standard git hook
  names and shell/batch scripts inside `hooks/`, case variants, symlinks, and
  submodules. **Consumer action:** advised at configuration. Repositories that
  configure a local `core.hooksPath` pointing into `src/` or `app/` should list
  that path in `pull_requests.publish.protected_paths` and
  `pull_requests.merge.protected_paths` in `.config/jig.yaml`.
