---
release: minor
---

### Added

- An agent can keep its work as a topic in the Hub and ask its person up to five
  questions there in one call. `jig topic write` creates a topic, takes its lead
  and writes its brief and journal. `jig topic read` finds a topic, page by page
  with `--after`, reads it back, and starts a new session with one short reply. `jig decision ask` asks: the questions get
  consecutive numbers together, or none does, and the Hub says which of them
  needs a signed-in person. The topic is private to the person who made the
  agent's token. A question cannot be answered in Jig yet. Every write names the
  revision it read and carries a request key, so a repeat is written once. The
  key of a topic's lead stays in a file that only your account can open, and no
  command prints it. Before you install this release, the Hub has to serve the
  storage release (schema 14, with several texts in one entry of the recovery
  log). After the first topic you can go back to that storage release and to
  none before it. Way back after serving: yes, until an agent creates the first
  topic. **Consumer action:** required at machine. Let the Hub serve the storage
  release first and take a backup, then install this one.
- *Jig tokens* in the dashboard offers a token for *An agent I talk to*, with the
  right to create topics, and says of each token who it is for. Only such a token
  works with topics. A topic closes to its agent when the token ends. For the next
  token you choose among your own open topics by title, up to 50, and the work
  goes on. A trusted front of an earlier version leaves out who a
  token is for, and the dashboard then revokes a new agent's token at once.
  **Consumer action:** required at machine. Update a trusted front together with
  the Hub.

### Changed

- `jig hub call` refuses the calls on topics and questions and names their own
  commands, because it would print the key of a topic's lead.
  **Consumer action:** none.
