---
release:
  hub: patch
---

### Changed

- The dashboard's Merge page has its approved design. Pull requests that are
  ready stand in a suggested order, by issue priority and then by size, with a
  reason for the first one. The others follow under **Also tracking** with what
  they wait for. A pull request that stops being ready says so and keeps its
  place until you leave the page or ask for another list.
- The details beside the list say what merging a pull request would mean: which
  ready ones the Hub must check again because they go into the same branch. A
  figure the Hub does not report yet is left out, or shows as "?" beside the
  others.
- On a phone the repository and the order have the full width for their names,
  and **Filters** stands beside the search.
