---
release:
  harness: patch
---

### Fixed

- Recovering an interrupted Linear pickup keeps a state or assignee change that somebody else made since the claim, also when it matches what the claim asked for. It still takes back the claim's own write when Linear's answer to it was lost. The host saves what each claim write asks for before it sends it, and on recovery reads the issue's history to see who made the change. When the history shows no proof, the claim stays and the host logs `claim-left`. When the history cannot be read, Linear's answers alone decide, as before. A person who edits under the host's own Linear user looks like the claim, as before.
