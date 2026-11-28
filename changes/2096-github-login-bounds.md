---
release: minor
---

### Fixed

- A GitHub login is now held to GitHub's own form wherever Jig checks one
  (`isGithubLogin`, a requested reviewer, `dispatch.person` and a parked
  question's person): at most 39 characters in all, an Enterprise Managed
  User's short code included, and no leading, trailing or doubled hyphen.
  Before, a 39-character handle plus a short code passed, as did `mona-`
  and `mona--lisa`. The dispatch dashboard's page now counts
  `plugin/shared/forge-logins.ts` among its sources, so a change to the
  check alone marks the built page stale.
- **Breaking:** The [hidden comment markers](../plugin/protocol/comment-markers.md)
  protocol is now version 5. Its drive-ledger schema narrows a parked
  question's person to the bounded login form above, so a ledger whose
  parked person is longer than 39 characters or has a leading, trailing or
  doubled hyphen now reads as malformed. Payload versions 1 through 3 retain
  their legacy recipient grammar; a writer uses version 2 when it carries a
  legacy recipient only, version 3 when it carries both a legacy and a
  managed recipient, and version 4 for strict managed-recipient records.
  **Consumer action:** required at configuration. Replace or remove a `dispatch.person`
  value. A tool that loads protocol URLs must move from the withdrawn v2
  URLs to v5; a tool that bundles a v2 schema can keep using its local copy.
  A tool that validates drive ledgers against the schema loads
  version 5, which takes only GitHub's own login form. Existing v1 through v3
  ledger readers remain compatible with their previously accepted recipients.
