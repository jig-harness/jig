---
release: minor
---

### Changed

- An enrolled dispatcher reads the refs and files the hub cannot keep
  through its checkout's own clone with Git, as it already read its
  configuration: one `git ls-remote` a tick answers every branch tip and
  tag of a repository, so the base branch heads that serialization and a
  stopped drive's conflict compare against, and the tags the release
  station waits for, cost no API request, however many base branches a
  tick reads; the change-area catalog is fetched through the clone too. A
  clone that cannot be trusted to reach the forge itself (several remote
  URLs, a URL rewrite, another repository), a listing that fails or a
  branch it does not name is read on the forge, as without a hub.
- An enrolled dispatcher counts its running drives' unresolved review
  threads (the thread samples, and serialization's thread counts) from the
  hub's thread inventory of each pull request the hub's copy served whole
  and current, sending the forge no GraphQL count for them; a pull request
  the copy does not serve is counted on the forge.
- The hub keeps each open pull request's changed files as the forge lists
  them at its head (one conditional request per 100 files, under the App's
  Pull requests permission), and an enrolled dispatcher's serialization
  reads them from the copy instead of listing each pull request's files on
  the forge, while the base branch's tip, read in the clone, is still the
  base commit the listing was read at. A pull request whose base branch has
  moved since, and a listing at an earlier head or base, cut at the forge's
  3,000-file limit, read while the pull request moved or that the hub could
  not read, is read on the forge.
- [ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-08--routes-of-the-reads-outside-the-world-view-v17)
  names the reads an enrolled dispatcher still makes on the forge: the
  board read and the release tag reads before a write, as checks at use,
  and park threads, reviewer-failure check runs, plan merge proofs and
  pickup-condition liveness until each moves to the hub, in the order of
  the cost the outbound-call ledger measures. The hub's GitHub App keeps
  its permissions: no Contents.
