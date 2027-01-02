---
release:
  hub: patch
---

### Fixed

- Work tells an attempt that a machine gave back before its agent started apart from one that ended: it says the attempt did not start and, to a viewer who may see that machine, why (its agent's account had no budget left, the tool its agent needs was missing, the machine refused to start it, shut down, or found the work held or closed at its source). A launch that was only reserved, that the runner refused outright, that was proven unused, or that a person resolved as absent counts as not started, here and for the round limits.
- The next repair round or follow-up of a pull request no longer goes back to the machine that gave the newest attempt back before its agent started while another machine can take it, so a machine that keeps refusing to start no longer keeps the others out. Otherwise it prefers the machine of the latest attempt whose agent started, or the one that opened the pull request.
