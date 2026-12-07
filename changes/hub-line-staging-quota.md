---
release: patch
---

### Fixed

- A host could stage split-line parts on the hub without bound: parts of
  generations it never completed with a manifest stayed stored, and the hub
  read every one back when it assembled the line. The hub now holds at most
  one generation's parts and bytes (16 parts, 16 MiB) of unpublished parts
  per repository line, refuses the generation of a part past either bound,
  and reclaims a staged part 6 hours after accepting it, when the line is
  next written and in the hourly trimming run. A manifest whose parts are
  missing or do not match is now acknowledged and named in the report
  answer's `refused` list instead of answered `400 incomplete-line`, which
  had stopped the host's report queue for good; the host drops a refused
  generation and stages the line again on its next tick, and does the same
  for a split line whose report answer never arrived.
