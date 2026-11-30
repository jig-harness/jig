---
release: patch
---

### Fixed

- `jig dispatch`: a batch pickup's question that names no member now waits for its answer, and takes it, when an open pull request carries the batch's anchor or the anchor rests in its `pr_open` state. The members the pass never claimed wait on the question like any other, and the question is raised on the anchor, including an anchor in `pr_open` under its own pull request. The answer leaves the anchor and its claim as they are, releases the members no session holds and the tracker reads unclaimed, and hands the chosen option to the next pickup of one of them, which acts on the answer for those members alone and makes no claim on the anchor; its launch record holds those members while it runs, and a launch the anchor is part of is never handed the answer. The answer reads done only once members were released, says which pickup it was handed to once one takes it, and is refused with why when no member is left to act on. A member of an answer's scope is launched apart from items outside it, and the answer waits, releasing nothing, while a member the record holds is still held by a session or another pickup, and is taken on a later tick once every member is free.
