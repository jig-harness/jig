---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- Hosted Hub mobile installable shell for Relay (`packages/app`, `packages/hub`, `packages/front`): added `manifest.webmanifest`, PNG launcher icons (`icon-192.png`, `icon-512.png`, `icon-maskable-512.png`, `apple-touch-icon.png`), standalone mobile metadata and four-edge `env(safe-area-inset-*)` layout insets, plus a cache-safe service worker (`/sw.js`) that caches only icons and immutable content-hashed static files, shows a plain offline page when the Hub is unreachable, can be switched off permanently via `"serviceWorker": false` in `hub.json`, and keeps older/newer page and Hub combinations working. **Consumer action:** none.
