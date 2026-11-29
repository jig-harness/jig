---
release: patch
---

### Fixed

- `jig dispatch`: a person's answer to a batch pickup's question that names no member no longer goes nowhere when an open pull request carries the batch's anchor, or the anchor rests in its `pr_open` state. The tick leaves the anchor and its claim as they are, releases the members the pass never claimed, and hands the chosen option to the next pickup of one of those members, which acts on the answer for those members alone and makes no claim on the anchor. The answer reads done only once members were released, says which session it was handed to once one takes it, and is refused with why when no member is left to act on.
