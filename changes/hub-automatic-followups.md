---
release:
  harness: patch
  hub: patch
---

### Changed

- After a merge, the Hub's publisher writes the follow-up automatically, records links to its writes and leaves an issue open if a person reopens it after the follow-up. A host administrator can set `"followupApproval": true` in `publisher.json` to approve the writes before publication. `"approval": true` no longer covers follow-ups. The agent's text notifies nobody and links only into the repository, a Linear comment lists what was left for later, and Work names what was left out. The follow-up reads open and resolved review threads within the Hub's GitHub budget.
