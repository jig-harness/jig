---
release: patch
---

### Fixed

- A dispatching host's ticks no longer wait behind one tick's slow workspace open or launch. `jig dispatch` holds its act lock (`tick.lock`) only while it decides what to launch and writes what holds it; a workspace's open and a launch's runtime call run outside it, so a woken tick for another repository acts meanwhile instead of ending as held after two minutes. A launch admitted before its workspace opens holds its account slot through a reservation every tick counts, and is given back when the open fails or the tick ends, so `max_per_account` and the host's load stay enforced across ticks. A repository's observe locks are given up once its own launches and close are done, and are lent to other ticks while another repository's launch runs. **Consumer action:** none.
