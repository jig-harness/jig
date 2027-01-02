---
release:
  hub: patch
---

### Changed

- The Hub reads each configured GitHub repository's visual icon from
  `repository.icon` in `.config/jig.yaml` or the conventional icon paths
  (such as `favicon.svg` and `apple-touch-icon.png`) and sends validated
  icons to the Relay dashboard, falling back to the generated badge when
  a repository has no icon. An SVG with a script, an outside
  address, `use`, `marker`, a filter or deeply nested masks also gets the badge, and so
  do the largest icons when all of them together are over 256 KiB.
