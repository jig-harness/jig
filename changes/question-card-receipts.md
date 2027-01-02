---
release:
  harness: patch
  hub: patch
---

### Fixed

- When Jig’s reply is lost, the question says that an earlier press may have
  been recorded. Repeating the same words after a reload or in another tab
  sends the agent one copy. This works until your sign-in ends, and for one
  day at most. A browser that gives websites no storage sends each press
  too, but only the open page can repeat it as the same one.
- When Jig is busy, the card says when to try again. An open question also
  says when the version on screen may be old.
- When Jig’s reply to archiving a topic is lost, the topic says that your
  earlier press may be recorded or not.
- A topic address with something extra after the question’s number no longer
  opens that question.
- *Done* on one task no longer waits because another task has just changed.
- The Hub’s description of its calls, which `jig hub api` prints, points to
  `jig decision ask` for new questions.
