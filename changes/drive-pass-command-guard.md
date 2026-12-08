---
release: patch
---

### Fixed

- A drive pass refuses direct Git pushes and pull-request merge commands. The guarded push still checks the person's push hold before it updates the pull-request branch.
- A drive pass also refuses a shell script it cannot read before the script runs, such as one built by an expansion or read from standard input. A GraphQL query built by an expansion, or read from a file, is refused too. So is a `gh api` write whose expanded endpoint could name a merge or GraphQL.
