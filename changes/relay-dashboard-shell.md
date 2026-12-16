---
release: minor
---

Implement the Relay dispatch dashboard shell, upper-right System/Light/Dark theme selector, phone bottom navigation, client-side host display filter, and real forge/tracker link resolution.

### Added

- Added the Relay top bar, navigation chrome (Work, Merge, Inbox, Health), Jig symbol-and-wordmark vector logo with theme-specific ink and accent, and responsive layout across desktop (1440px, 1920px) and phone (320px, 390px) viewports with a fixed touch-friendly bottom navigation bar on phone widths while keeping History, Help, local-view, and Send settings reachable. **Consumer action:** none.
- Added the upper-right System/Light/Dark theme selector that reactively tracks `prefers-color-scheme` changes in System mode, persists explicit choices in browser storage with graceful in-memory fallback when storage is unavailable, and honors `?theme=light|dark|system` visit overrides without overwriting storage or breaking query/hash routing. **Consumer action:** none.
- Added the client-side host display filter (`All dispatches` or individual enrolled hosts with stale markers) that narrows displayed view data across views without triggering extra server requests or breaking standalone single-host dashboards. **Consumer action:** none.
- Wired the shared Relay work model and `WorkRecordLink` component to real forge and tracker link resolvers (`dashboard/src/links.ts`), harvesting nested linked-item and dependency-hold bases and rendering clean plain identifiers whenever a safe URL is unavailable. **Consumer action:** none.
