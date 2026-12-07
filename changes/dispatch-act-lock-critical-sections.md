---
release: patch
---

### Fixed

- A dispatching host's ticks no longer wait behind one tick's slow workspace open or launch. `jig dispatch` holds its act lock (`tick.lock`) only while it decides what to launch and writes what holds it; a workspace's open and a launch's runtime call run outside it, so a woken tick for another repository acts meanwhile instead of ending as held after two minutes. A launch admitted before its workspace opens holds its account slot through a reservation every tick counts, and is given back when the open fails or the tick ends, so `max_per_account`, `followup_concurrency` and the host's load, its validation forecast included, stay enforced across ticks. A tick that cannot read another's reservation launches nothing more, and a tick that cannot mark the repositories it acts on stops before it acts. A repository's observe locks are given up once its own launches and close are done, and are lent to other ticks while another repository's launch runs; a repository another tick acted on meanwhile is left to that tick. **Consumer action:** none.
