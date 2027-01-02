---
release:
  harness: patch
  hub: patch
---

### Fixed

- **A topic stays readable after you go back a release.** If a newer Jig wrote
  something in a topic that this one does not know, `jig topic read history` used
  to fail for the whole topic. Now it shows the rest and says that something was
  left out, and so does the topic's page. Open questions and tasks stay listed.
  Jig cannot know whether the unknown entry changed what is open, so that topic
  takes no answer and no *Done* until the newer Jig is back. Each card says so,
  also after you send words, and names an answer that is already recorded. You can
  still write to the agent. If the newer Jig marked the entry as one whose changes
  this Jig already shows in what is open, the topic goes on taking answers.
