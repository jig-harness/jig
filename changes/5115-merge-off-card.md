---
release:
  hub: patch
---

### Fixed

- The Inbox card of a ready pull request no longer names a Merge button that
  cannot come. While facts from GitHub are missing or old, the opened card
  asks nothing, says when Jig last read the pull request in full and links to
  it. Where merging through Jig is off for the repository, the card says that
  and links to GitHub. Where the button is missing for another reason, such as
  the person's access, a hold or a newer commit, the card gives that reason.
  A person who may not merge is not asked to, in the list or on the card.
