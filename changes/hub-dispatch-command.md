---
release:
  hub: minor
---

### Added

- `dispatch hub.json <owner>/<repository>#<number>` on the hosted Hub's server
  reads one GitHub issue and offers it to the enrolled host, or names the reason
  why not. The host finds the offer in its feed, also after the Hub restarts.
  The Hub also lists the open issues of its GitHub repositories every five
  minutes, so it knows an issue whose webhook never arrived. The existing plugin
  remains the production dispatcher.
