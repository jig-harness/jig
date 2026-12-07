---
release: patch
---

### Fixed

- `jig dispatch` no longer re-drives a drive parked on its round ceiling or
  its divergence park (`round-ceiling`, `divergence-stop`) when its pull
  request conflicts with its base. The drive would only park again before
  any pass, so each move of the base cost a launch, an account slot and a
  `jig:parked`/`jig:driving` label flip. It now stays parked until a person
  answers the park or re-arms the drive. A drive parked on an ordinary
  question whose pull request conflicts is re-driven once per head of the
  pull request, so a base that keeps moving no longer re-launches it.
