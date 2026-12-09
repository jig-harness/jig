---
release: minor
---

### Added

- The Linear adapter can read on a Linear OAuth application's token beside
  the personal key, so the dispatcher's bookkeeping reads spend the
  application's own rate limit instead of the person's. Set
  `issue_tracker.linear.app.client_id` and `client_secret` in the host's
  user file as credential references, which the machine file's
  `credential_command` resolves. Queue, pool, history, relation, comment,
  label, state and field reads go on the application's client-credentials
  token; claims, assignment changes, comments, answers sent with `jig send`
  and every other write stay on the personal key. The token is cached for
  the host under `$JIG_HOME/linear-app/`, readable by the host user alone,
  and renewed a day before it expires. A team the application cannot see (an
  application sees public teams only) is read through the personal key, and
  the process says so once. An issue of a team the application cannot see
  is expected to be left out of a list (assumed, not yet confirmed live) the application reads (a queue, an issue's
  relations, parent or children), so a workspace whose issues relate across
  private and public teams should leave the setting unset. A token cache
  that cannot be written never fails a read: the read goes on the personal
  key. The application's calls are recorded in the
  cost ledger under their own credential, and `jig budget` names them
  ([configuration](../plugin/CONFIGURATION.md#a-linear-application-beside-the-personal-key)).
  A host without the setting sends every call on the personal key as
  before. **Consumer action:** none.
