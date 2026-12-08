---
release: patch
---

### Security

- Verify GitHub repository write permission when accepting an author's comment through Jig's shared trust rule. Comments remain readable when their author's permission cannot be verified.
- A drive stops before a pass, as a read failure the dispatcher may re-drive, when a takeover claim's author permission cannot be verified, instead of running beside a possible successor.
- A decision that a comment with an unverified author could change waits until the permission reads. A login that is no user account, as an app's bot is, counts as unable to write.
