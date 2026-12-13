---
release: minor
---

Repositories now carry a visual icon that the dispatch dashboard and hub auto-detect and display beside repository names wherever one is available: cards, repository rows, repository filter chips and enrolled hub hosts. A repository without a usable icon shows none, and the chips fall back to a branch glyph on small screens or beyond the desktop chip limit. An icon is read only within the repository's own root, decided on the open file itself, so a host whose platform exposes no view of that file reads no icon rather than trusting a path a swapped link can redirect.

### Added

- Auto-detection of a repository's visual icon (`favicon.svg`, `public/favicon.svg`, `apple-touch-icon.png`, `public/apple-touch-icon.png`, and standard `favicon`/`icon`/`logo` SVG or PNG paths, ≤ 64 KiB) with an optional `repository.icon` override in `.config/jig.yaml` ([CONFIGURATION.md](../plugin/CONFIGURATION.md#repository)); a declared but invalid override shows no icon rather than silently falling back to a conventional one.
- Per-repository visual icons across the dispatch dashboard and hub: the dispatcher attaches the validated base64 `data:` address to `LineRepo.icon`, replicates it through the hub's snapshot fold, and renders it beside repository names on cards, repository lists, repository filter chips and enrolled hub hosts.
- Repository visual icon practice in [M12 — Parallel-agent ergonomics](../modules/M12-parallel-agent-ergonomics/README.md) (with tool mappings in [M12 mappings](../modules/M12-parallel-agent-ergonomics/mappings.md#repository-visual-icons)), adoption guidance in [greenfield](../adoption/greenfield.md) and [brownfield](../adoption/brownfield.md), and the `M12/repository-icon-present` audit criterion.
