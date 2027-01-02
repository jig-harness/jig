---
release:
  harness: minor
---

### Security

- Two of the dispatcher's requests to GitHub change: the query for review
  threads asks for more fields, and a follow-up reads an issue's comments with
  `per_page=50` (was 49). The dispatcher's own `gh-wrapper` check admits both.
  A wrapper that admits only the earlier forms refuses repair rounds with review
  threads and every follow-up of a GitHub issue. **Consumer action:** required
  at machine. If the host's `gh` is a wrapper with admission rules of its own,
  let it admit both requests, and update it together with the dispatcher.
