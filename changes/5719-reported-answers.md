---
release: minor
---

### Added

- An answer that a person gives in the agent's chat counts. The leading session
  records it with `jig topic write report`, which quotes the person's message or
  says that they pressed an option in the agent's own dialog
  ([topics and questions](../packages/harness/README.md#topics-and-questions)).
  One message can answer several questions. The card says *Reported by the
  agent*, shows the quoted message to its author and the topic's owner only, and
  one press changes the answer. Devices that hear of an agent's questions hear of
  a report too, as a number. A report answers no protected question, changes
  no answer that is there, and is refused for every token but the leading
  session's own. Jig does not see the message itself, and the card says so. Way
  back after serving: yes, to a release that has topics. The answers stay, and
  that release's card says of them that somebody answered. **Consumer action:**
  none.
