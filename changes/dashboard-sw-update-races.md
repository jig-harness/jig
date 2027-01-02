---
release:
  hub: patch
---

### Fixed

- A dashboard page opened from the device or returned to after an absence now adopts a newer Hub release reliably even when live feed requests wake the previous service worker during activation or the new worker takes over before page startup finishes.
- Switching off the dashboard service worker now reloads a cached page from the Hub reliably even when the off switch arrives while that cached page is still committing.
- The dashboard still opens when the browser refuses its service worker, or when that worker was replaced just before the page started.
