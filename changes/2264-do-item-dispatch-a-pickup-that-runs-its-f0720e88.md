---
release: patch
---

### Fixed

- A pickup distinguishes a busy claim lock from a tracker refusal and can recognize a claim it already made.
- The dispatcher retries a failed single-item pickup once under its existing claim when its tree is clean and no pull request carries the item.
- The pickup station shows claims made for a served person, including any stalled pickup need.
- Pickup outcome logs use the reported cause to distinguish tracker refusals and gate failures.
