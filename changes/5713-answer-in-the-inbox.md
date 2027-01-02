---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- **Answer an agent's question in the Inbox, with one press.** A question that an
  agent asked with `jig decision ask` has a card under **Decisions** and **All**.
  It shows what stands still, the options with the recommended one first, what
  each leads to and what it costs. The button names the answer, as in *Send "One
  page"*. The card then says that the answer is recorded and whether the agent has
  received it.
- You can change an answer. Before that, the card says whether the agent has received
  the first one and how much refers to it.
- If somebody else answered first, or the question changed while you read it,
  your press records nothing. The card says so and shows both versions side by
  side. Without a connection it says that the answer was not sent. If the reply to
  an earlier press was lost while the page is open, it says that the earlier one
  may be recorded or not, and that sending it again is safe. When it turns out
  that the earlier one counts, the card says so before you can change it.
- **Later** puts a question aside for you alone, **Explain this** asks the agent for
  more, and **In your own words** writes to it. None of them answers the question.
- A question that cannot be undone, or needs rights that no answer gives, is shown
  without a button that answers.
- The number on **Inbox** counts these questions.

### Changed

- **Breaking:** `inbox.post` refuses a new message of kind `question` with
  `invalid-request`, stores nothing and names `jig decision ask`. A question
  belongs to a topic, where a person can answer it. A repeat of a question that
  the Hub took before gets its receipt, and old questions stay readable until
  their 14 days end. Messages are unchanged. **Consumer action:** required at
  machine. A script that posts questions asks them with `jig decision ask`
  instead, with a token that a person made for an agent.
