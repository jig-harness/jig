---
release: patch
---

### Fixed

- `drive-pr` reads CodeRabbit's usual chat replies to a held thread as
  acknowledgements: a reply that thanks the author, notes the fix is not yet
  pushed or says it will check again on the next push, with plain
  `@` mentions or a multi-line quote of the author's outcome reply, no longer
  counts as a newer comment. Before, such a reply kept the held thread from
  resolving, and the drive re-answered it each round until it stopped on
  `divergence-stop`. A reply that asks for more work, disputes the fix or
  reports a remaining defect is still triaged. The acknowledgement is read
  as a closed set of clauses within 400 characters of prose, where an
  opener alone (`Noted.`, `Makes sense.`) is a complete acknowledgement;
  before, a no-further-work statement was required. A quote block is
  recognized as the echoed reply by its first line, and its continuation
  lines are read only for a severity line; before, every quoted line had
  to carry an outcome token.
