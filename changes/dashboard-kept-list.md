---
release:
  hub: minor
---

### Changed

- The dashboard keeps the last list it was shown on the device and, when it
  opens again, shows it at once ("as of" its time) and asks the Hub only for
  what changed since. Nothing in it can be acted on: buttons wait for the
  Hub's answer, and a kept pull request never says it is ready to merge. When
  the Hub no longer knows that position, the page reads the whole list again
  and shows the kept rows as old until the new ones are there. A list read in
  pages goes on from the page it reached after a pause, and the first page
  shows while the rest comes. The kept list is removed at sign-out, when the
  grant ends or narrows, and with *Forget this device* on the Account page;
  private browsing or a full disk leave the page working without it.
- A page hidden while the Hub's wait for a refused list page runs shows it is
  offline, not that it is catching up.
