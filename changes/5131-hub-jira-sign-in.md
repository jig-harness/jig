---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- The hub's program can sign in to a Jira Cloud site through an OAuth 2.0 (3LO)
  app and keep that sign-in: `consent-jira` asks for the consent once and checks
  what it reaches, and `renew-tokens` renews the access token, with the same
  checks each time, without giving the hub or the dispatcher the refresh token
  or the app's secret. All its files lie in one folder of root for each site and
  app, and the setting names only the account that may read the access token. On the hub's own machine the browser of the person who
  started it can come back through the front, so that nobody copies an address.
  The hub shows a sign-in that needs a person on Health and through Web Push,
  and counts its requests against an hourly budget. The token file it keeps is
  the one that `sources.jira` reads
  ([setup](../packages/hub/README.md#signing-in-to-jira)). Before an older
  release starts, an entry with the key `jira-sign-in` is taken out of
  `sources.breakers`, because an older hub refuses to start with it.
  On a machine that the hub's installer set up, `tools/hub-install/jira.ts`
  puts the settings, the folder with its rights and the renewal in place, asks
  for the consent and only then lets the hub read Jira; it takes all of it away
  again, and gives the sign-in to another account. `doctor.ts` there says how
  the sign-in stands and what to do.
  **Consumer action:** none.
