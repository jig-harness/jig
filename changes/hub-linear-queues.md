---
release: minor
---

### Changed

- The dispatcher's Linear queue read, with a hub or without, now orders the
  issues newest created first with the issue key breaking a tie, the order
  Linear gives a list that names none; it differs from before only for
  issues created in the same millisecond. A hub's copy of a queue comes back
  in that same order, since a queue's order can change what a tick picks up.

### Added

- An enrolled host's dispatcher tick now reads its Linear queues through the
  hub when, and only when, the hub can show a queue whole and equal to what
  the host's own key would read. Linear grants access by team, so the host
  serves a queue only while the teams the hub's Linear application sees
  equal the teams its own key sees, which it reads once a day and keeps
  under the key's local fingerprint (never sent to the hub). It resolves
  each email identity it serves to the Linear users its queue read matches,
  also once a day, asks the hub for those users' rows in the queue's
  states, and takes them apart with the Linear adapter's own parser. A
  display-name identity, which another user may come to match within that
  day, reads its queue directly. A queue the copy cannot show whole and
  current is read on Linear that tick, the reason logged and recorded under
  `hubNotServed`: more than 250 rows, a row or an answer too large, an
  issue a row names that is owed a read, gone or known by another key, a
  finished state, a row naming an issue of a team outside the host's
  approved scope (whose rows the hub withholds), a row that does not parse,
  an identity that does not resolve, or a hub that stops. A served queue's
  change probe answers from the hub's copy where it holds the queue whole,
  and goes to Linear otherwise, so the original probe and queue calls cost
  what they did before; eligibility lookups can add cold-cache calls.
  Launch-time checks at use, including the live open-blocker
  re-check before pickup, always run directly against Linear. A queue read
  through the Linear command-line client, GitHub Issues queues that name a
  project board, and Jira queues stay the host's own reads.
- The hub keeps each served Linear team's queue rows: every open issue as
  the dispatcher's queue read selects it (one shared selection), read
  hourly in pages of 25 (203 Linear points a page measured, whatever its
  size; Linear's documented rule prices a page of 25 at about 9,000, the
  bound the page size keeps under its single-query limit) and on each issue
  delivery, which now marks its issue to be read (about 200 points a read).
  A row whose issue changed, or whose parent or child moved, marks the rows
  that name it to be read again; a change more than 100 rows carry (an epic
  with many children) leaves them to the next hourly inventory, their queue
  reading as behind meanwhile. A row past 32 KiB is kept as a stand-in that
  makes its queue read directly. Linear documents no webhook for a relation
  added or removed, so hourly reconciliation is the expected path and the
  75-minute value is the dispatcher's acceptance bound; a blocker the copy
  misses never starts work, since a pickup's
  fresh read re-reads its relations on Linear. It reads the team's workflow
  states and the teams its application sees hourly too. `read` answers
  `{kind: "teams"}` and `{kind: "queue-rows", queue, assignees, states}`
  from the copy alone (refusing the watch credential), for a hub whose
  `hello` names `read-linear-queues-v1`.

### Fixed

- A host whose approved hub scope names a Linear queue as its
  `serve_defaults` namespace (`linear:eng`) is now covered for that team's
  reads and change feed `scope: true` subscriptions, as one named by its
  key (`ENG`) is.
