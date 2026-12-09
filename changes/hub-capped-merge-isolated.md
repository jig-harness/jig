---
release: patch
---

### Fixed

- One merged pull request whose hub read passed the hub's fact or page cap
  (`pullReadIncomplete`) no longer sends the whole repository's merge listing
  to the forge on every dispatcher tick. The dispatcher serves that merge from
  the hub's copy when the held read confirmed every fact the merged listing
  reads (link, title, head branch and commit, creation and merge times, merge
  commit, and labels and description where it reads them), and lists only
  that pull request's comments on the forge. A held merge whose facts an
  earlier read left behind still sends the merges to the forge.
