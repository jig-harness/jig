---
release: minor
---

### Added

- A merged pull request's follow-up that waits on terminals the runtime cannot report now carries a decision on the line. Answering **Ignore the terminals: start the follow-up** with `jig send` records that those terminals are settled for that pull request and workspace, and the next tick starts the follow-up under its usual claim, hold and account checks; an agent the runtime reports working still holds it back.

### Fixed

- Under the `process` session runtime, a process that Orca's terminal host or chat-session host owns in a workspace (an idle login shell, a daemon an Orca chat session started) is judged by Orca's own report for that workspace instead of counting as a terminal the runtime cannot report. Where Orca reports no unverifiable terminal there, a merged pull request's follow-up is no longer held, and the agents Orca reports join the workspace's. A process no host accounts for still holds the follow-up; without Orca, nothing changes.
- A tick that cannot read a repository's pull requests keeps that repository's open follow-up needs on the line as they were, so a forge outage no longer closes them and opens them again as new needs on the next tick.
