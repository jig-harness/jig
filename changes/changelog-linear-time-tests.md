---
release: patch
---

### Fixed

- The changelog skill's tests that prove its reader works in linear time no longer fail on a busy machine. Before, they checked each reading against a fixed 5-second limit. Now they compare the time at one input size with the time at a size eight times larger, and still fail when the work grows quadratically. **Consumer action:** none.
