---
release:
  harness: minor
  hub: minor
---

### Added

- The installed dispatcher carries an offered issue to one draft pull request:
  it claims the offer, runs the isolated agent, waits for `approve <id>`, pushes
  one new branch and opens the draft, and then takes the next issue. It needs
  `publisher.json` and `agent.env` in its directory; the README of the Hub lists
  the setup in order. `proposals` shows what a publication waits for. The patch
  and the text of an attempt that ended before its publication stay in
  `unpublished` in the dispatcher's directory. The
  existing plugin remains the production dispatcher.

### Changed

- A hold no longer ends an attempt. A running agent finishes, and the push and
  the pull request wait until the hold is released, however long it lasts. A
  stop ends a running agent or a waiting publication.
- A Hub or GitHub that does not answer, or a token that GitHub refuses, no
  longer ends an attempt that has a proposal. The dispatcher asks again with
  growing pauses.
