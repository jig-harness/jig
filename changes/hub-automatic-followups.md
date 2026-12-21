### Changed

- After a merge, the Hub's publisher writes the follow-up automatically, records links to its writes and leaves an issue open if a person reopens it after the follow-up. A host administrator can set `"followupApproval": true` in `publisher.json` to approve the writes before publication. The follow-up reads open and resolved review threads within the Hub's GitHub budget.
