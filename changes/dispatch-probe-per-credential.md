---
release: minor
---

### Changed

- The dispatcher's forge change probe (`jig dispatch probe`) now runs once
  for each forge credential the host reads its repositories with. Where the
  `gh` client picks its account by the repository a command addresses, as a
  host serving several people's accounts does, each account's repositories
  are searched in their own run, named to the client by `GH_REPO` and admitted
  against and recorded under that account's quota owner, so a repository the
  signed-in account cannot see no longer waits for the sweep. A run refused
  for a rate limit skips that account only, and the report says why and when
  it clears. The floor under the probe's interval is computed for each quota
  owner and binds on the largest; `jig dispatch install` prints each owner's
  floor when there is more than one. The probe's report lists each
  credential's run and names each repository not visible to its account
  ([CONFIGURATION.md](../plugin/CONFIGURATION.md)). Each further account
  costs one more GraphQL search, 2 points before pagination, on its own
  allowance. Each account's run reads from its own last read, so an
  account skipped for a while reads the whole gap when it runs again, and a
  repository whose owner lookup failed is read as the signed-in account with
  the report saying why. With one stored `gh` login serving several
  accounts, `jig budget` now shows the probe's requests per
  repository-scoped credential, one row for each account's run, rather than
  under the login itself. **Consumer action:** none.
