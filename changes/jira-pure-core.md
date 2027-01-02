---
release:
  harness: patch
---

### Changed

- The Jira adapter's pure core (documents, JQL, the issue model, pages,
  relations, state and field mappings, facets, client and tracker reads,
  attachments, reports, and error and rate-limit classification) sits under
  `packages/harness/src/shared/tracker/jira/core` with the credential, quota
  store and claim lock passed in, so it can be loaded without the harness's
  runtime. The harness keeps thin wrappers that supply them.
