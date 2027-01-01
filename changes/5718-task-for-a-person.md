---
release: minor
---

### Added

- **An agent can hand you a task, and it ends on your word.** The leading session
  of a topic runs `jig task add` with a title and steps, and as far as it knows
  the place, the minutes, whether a phone is enough, how you see that it worked
  and what stands still until then. The card stands under **Tasks** in the Inbox
  and counts there, under **All** and in the menu. On a phone, tasks that need a
  computer come last. Tick the steps for yourself, press **Done**, or write to
  the agent why it is not done, which closes nothing. The card then says "Done, on
  your word". Jig checks nothing, and no token can say that a task is done.
- The agent may look and open the task again with `jig task reopen`, which needs a
  reason. The reason stands on the card, and the history keeps it beside both of
  your words. `jig task revise` changes an open task: a card that you have open
  says so, and *Read version 2* stands in the place of *Done*. `jig task withdraw` takes
  one back.
- A question or a task can wait for a task, and a task for a question. A question
  can be answered once its task is done. If the task is opened again, an open
  question waits again, and an answer already given stays.
- `jig topic wait` ends for a finished task as it does for an answer, and takes the
  numbers of tasks, such as `T2`. `jig topic write create --first-task` begins the
  numbers above those that an older list gave out.
- Devices that get notices about agents' questions get them for tasks too. The
  notice says only how many wait.
- Steps are plain text. An `https://` address is a link that shows the whole
  address, and nothing in a step is ever run.
- **Way back after serving:** yes. The release before shows no tasks and keeps
  them. There, a question that waits for a task goes on waiting, and `jig topic
  read history` fails for a topic with tasks. **Consumer action:** none.
