---
release: patch
---

### Fixed

- `jig dispatch` no longer launches a re-arm for a drive whose `divergence-stop` or `round-ceiling` park a person answered with an option that keeps it stopped (**Finish by hand**, **Re-scope or close**, a note or a free answer). The tick reads the answer with the same rule the drive does and reports the pull request as stopped by that person, naming the decision and the option chosen, with its labels left parked; before, it spent an account slot, flipped the labels to driving and back, and recorded a failed drive that told the person to re-arm. **Continue driving** and **Allow one more budget** still re-arm, and `--past-ceiling` stays the way to drive on.
