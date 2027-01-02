---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- The Hub accepts agent-reported answers from a topic's leading session, shows
  *Reported by the agent* on the Inbox card with the quoted message visible to
  its author and the topic's owner only, and lets one press change the answer.
  Devices that hear of an agent's questions hear of a report too, as a number. A
  report answers no protected question, changes no answer that is there, and is
  refused for every token but the leading session's own. Jig does not see the
  message itself, and the card says so. Way back after serving: yes, to a
  release that has topics. The answers stay, and that release's card says of
  them that somebody answered. **Consumer action:** none.
