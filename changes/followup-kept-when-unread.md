---
release: patch
---

### Fixed

- A finished follow-up of a merge is no longer lost because its evidence could not be read (#5449). Before, a spent request budget at the end of a run counted as "the evidence changed": the result was dropped, and one of its three tries was gone. Now the Hub says that it could not read it, why, and when to ask again, and the host keeps the result, waits and asks again until the run's own deadline. A last look that is slow in all counts the same: the host now has 35 seconds for it instead of about 5, and a late answer to an earlier look is never taken for a later one. A Linear issue that could not be read is waited for too. Evidence that did change is still refused. A follow-up whose host stops or whose lease lapses gets that try once more, but only once in a row, so a person still takes over in the end. When an attempt failed while the merge or its issue could not be read, the Hub now reads them again itself and offers the follow-up again; before, an issue that was closed by then could hold it for good. After twelve attempts in a row that never started an agent, a person takes over too. **Consumer action:** advised at machine. Update the Hub and its hosts. With an older one on either side, a finished result can still be lost.
