---
release:
  harness: minor
  hub: minor
---

### Added

- A dispatcher host that only runs agents can let dashboard merges go on
  without holding the front's secret or a merge token. Its `publisher.json`
  sets `"merge": {"send": false, "dashboardOrigin": …, "browserState": …}`;
  the harness proves that its agents reach neither the dashboard nor the
  browser's state, and the host is never offered a merge. `"browserState":
  "none"` states that no browser on a host holds a dashboard session. Upgrade
  the Hub first: an older Hub refuses the report, and merging stays off
  ([setup](../packages/hub/README.md#send-dashboard-merges-from-this-host)).
