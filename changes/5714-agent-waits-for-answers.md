---
release:
  harness: minor
  hub: minor
---

### Added

- An agent's session waits for its person's answers with `jig topic wait --lead
  <name>`, and no model runs meanwhile. The command ends three minutes after the
  last thing the person said or did (an answer, a message, a request for an
  explanation, a finished task), prints them in one line, up to a hundred, and
  says how to read the rest. With the numbers of questions and tasks it ends as
  soon as none of them is open. Its exit code tells an answer from a question
  that ended without one, the time limit, a lost lead, lost access and a
  cancelled wait
  ([how a wait ends](../packages/harness/README.md#how-a-wait-ends)). A Hub that
  restarts or is away does not end it. The Hub holds at most 32 such waits at
  once, and further ones ask again every 30 seconds. Way back after serving: yes,
  to the release before. The command then says that this Hub does not serve it.
  **Consumer action:** none.
- `jig topic write lead` gives the owner's next session the answers that no
  session has read yet, up to a hundred in the same reply, and the command for
  the rest. The session before is told since when
  another one leads. **Consumer action:** none.
