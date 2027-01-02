---
release:
  hub: minor
---

### Added

- When the hub refuses a company sign-in, a person can now choose "Sign in as
  somebody else", and the provider asks who it is. Until now "Sign in again" gave the same
  answer for as long as the browser was signed in at the provider.
- When the company's provider sends a person back with an error, the hub's log now
  names it: `hub.sign-in-failed` with a code such as `provider-said-access-denied`
  or `provider-said-invalid-scope`. Until now the log said nothing.
- When the hub itself opens no session after a good sign-in, its log now says so:
  `hub.sign-in-failed` with `hub-quarantined` in the first six minutes of a new
  hub or after a restore, and `hub-paused` when it cannot record a session.

### Fixed

- The installer's `doctor.ts` starts in a clone that has only its dependencies.
  Until now it stopped with "Cannot find module '../../generated/contract/index.ts'".
  The installer's guide now also says to run `bun run generate`, which
  `owner-chores.ts` needs.
- A provider that calls a wrong client secret `unauthorized_client`, as Keycloak
  does, is now logged as `client-refused` instead of `request-refused`.
