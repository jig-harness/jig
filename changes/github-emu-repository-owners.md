---
release: patch
---

### Fixed

- A repository owned by a GitHub Enterprise Managed User (`mona_acme/tools`) is accepted wherever Jig reads a repository's owner: an address, `issue_tracker.github.repository`, a user's board address (`https://github.com/users/mona_acme/projects/3`), an issue key or its web address, the git remote, `reflection.github.repository`, and the repository `gh` reports to the drive and to review-comment resolution. An organization's board address still takes no underscore.
