---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- **An agent can hand you a task, and it ends on your word.** The Hub stores
  tasks in a topic and shows each card under **Tasks** in the Inbox, under
  **All** and in the menu. On a phone, tasks that need a computer come last.
  Tick the steps for yourself, press **Done**, or write to the agent why it is
  not done, which closes nothing. The card then says "Done, on your word". Jig
  checks nothing, and no token can say that a task is done.
- Reopened tasks keep their reason on the card and in history beside both of
  your words; revised open tasks show *Read version 2* in place of *Done*; and
  withdrawn tasks are removed from open work.
- A question or a task can wait for a task, and a task for a question. A question
  can be answered once its task is done. If the task is opened again, an open
  question waits again, and an answer already given stays.
- Devices that get notices about agents' questions get them for tasks too. The
  notice says only how many wait.
- Steps are plain text. An `https://` address is a link that shows the whole
  address, and nothing in a step is ever run.
- **Way back after serving:** yes. The release before shows no tasks and keeps
  them. There, a question that waits for a task goes on waiting, and `jig topic
  read history` fails for a topic with tasks. **Consumer action:** none.
