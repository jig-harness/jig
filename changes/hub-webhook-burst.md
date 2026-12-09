---
release: patch
---

### Fixed

- The hub's webhook listener refused a CI fan-out that sent more than 100
  deliveries from one source in a single second: the excess was answered 429
  and only came back later, through the redrive job. A source may now send up
  to 500 deliveries in one second, as long as it stays under 100 a second on
  average over 10 seconds. A flood above that is still answered 429, counted
  as rate-limited as before, and GitHub's refused deliveries still come back
  through the redrive. No setting or schema changes.
