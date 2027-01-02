---
release:
  harness: minor
  hub: minor
---

### Added

- **An agent on a host can end its attempt with a question.** When the Hub's
  offer allows it, the agent of a pickup can hand over one question for a person
  instead of a proposal, with every managed agent tool. The harness refuses an
  invalid or oversized question. The dispatcher keeps the question before it
  ends the session, sends it once also after a restart, and publishes nothing of
  that attempt. The next attempt reads the person's answer as data, under the
  same permissions, tools and limits. A dispatcher offers this only when its
  harness can do it, and works on as before with an older Hub. Update the Hub
  first, then the dispatcher and harness of each host.
