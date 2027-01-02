---
release:
  harness: minor
  hub: minor
---

### Added

- End-to-end Linear issue execution on a Hub host: the host reads offered Linear issues (text, comments, relation links, and attachments as untrusted data) into the frozen worker snapshot, performs configured idempotent claim writes (`state` and/or `assignee`), opens draft pull requests in the Linear team's mapped GitHub repository with the verified issue key in both title and commit, and settles merged pull requests on Linear with a single comment containing the pull request link and workflow state transition, each once across crashes.
- Per-organization `linear` configuration in `publisher.json` enforcing one `0600` Linear write token file per organization (never exposed to workers) and refusing issues of another team, another organization, or an unmapped repository.
