---
release:
  hub: minor
---

### Added

- The hosted Hub's Relay app has an Inbox. Answer a parked question, or
  dispatch a ready GitHub issue, from the browser with your own GitHub token.
  Relay shows exactly what it will send, checks the target again and sends it
  straight to GitHub. The Hub never receives the token.
- Relay can keep your GitHub tokens encrypted behind your device's unlock. This
  is on by default on a phone.
- Relay can ask the Hub to hold, stop, release or evaluate work again, and can
  create and revoke short-lived Hub tokens for the command line.
- When the Hub asks Relay to wait, Relay holds every read until the wait ends
  and says so, instead of asking again at once.
