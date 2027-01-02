---
release:
  hub: patch
---

### Fixed

- Opening the dashboard no longer keeps a hub with a long history busy for
  about a minute. The hub looked for the change that opened each pull request
  by reading its whole history once per pull request, ran past the page's five
  seconds, and was asked for the rows again in ever smaller pages, down to one
  row each. It now reads that history once for the whole view, and a slow first
  answer no longer splits the view into hundreds of requests.
