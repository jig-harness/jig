---
release: minor
---

### Added

- Dispatch dashboard Progressive Web App shell polish: added `viewport-fit=cover` with four-edge `env(safe-area-inset-*)` layout insets, an `apple-touch-icon.png` (180x180) and standalone mobile metadata, `manifest.webmanifest` display overrides, and a cache-safe service worker (`/sw.js`) served with `worker-src 'self'` CSP and registered only on tokenless secure origins so authenticated and dynamic routes are never cached. **Consumer action:** none.
