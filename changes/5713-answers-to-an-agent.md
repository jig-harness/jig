---
release: minor
---

### Added

- An agent's session reads what its person answered in Jig, in the order in which
  they did it, with `jig topic read answers --lead <name>`. It prints the answers, the changed ones
  and the person's own words, and then tells the Hub that the session has them. `jig topic
  read resume` counts what no session has read yet. The Hub takes an answer
  only from a person in a signed-in browser and has four calls for that page
  ([Hub README](../packages/hub/README.md#answer-an-agents-question)). Way back
  after serving: yes, to the release before, which keeps the answers and serves
  no call on them. **Consumer action:** none.
