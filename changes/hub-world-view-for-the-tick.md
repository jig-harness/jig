---
release: minor
---

### Added

- The hub keeps more of what a dispatcher tick reads: each pull request's conversation comments, which carry the drive ledgers and follow-up markers, its creation time, author, body, base and head, and when it merged; and for each repository its name and default branch, its open GitHub issues, for a queue kept on GitHub Issues, and its recent merges. It keeps them from webhooks (`issue_comment` and `issues` included), the re-validation of active pull requests and the hourly sweep, and serves them over `POST /v1/read`, which also takes a GitHub issue as `{kind: "issue", repository, issue}`. The change feed versions GitHub issues as it does pull requests: a ledger comment moves its pull request's `comments`, a merge its `state`. The configuration file on the default branch stays a host's own read, since the hub's GitHub App has no Contents permission. [What each copy holds and what it costs](../plugin/hub/README.md#what-runs).
  **Consumer action:** none.
- An enrolled host's tick reads which repository each checkout is through the hub when `hello` advertises `read-v1`, asking for a copy no older than its freshness class allows, all its checkouts in one read. A read the hub does not answer, or answers without a fresh enough copy, is made directly; a hub that fails mid-tick is not asked again in that tick, its receipt's hub note says since when and why, and the tick plans as it would have directly. The forge's pull requests and the tracker's queues are still read by the host itself.
  **Consumer action:** none.
