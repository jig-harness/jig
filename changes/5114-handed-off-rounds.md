---
release:
  hub: minor
---

### Added

- The hosted Hub's Inbox card for a pull request whose repair rounds stopped now says why they stopped, shows what the last round said, and links to the pull request. When the Hub could not read enough of the pull request from GitHub in time, the card says so and since when, instead of suggesting that a repair failed. A person who may operate the work can ask for one more round at the commit the card shows (the Hub reads the pull request again first, and starts a round only if it is still needed), or stop here until a person releases the stop in Work ([Hub README](../packages/hub/README.md#repair-the-pull-request)).
