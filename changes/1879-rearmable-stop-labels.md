---
release:
  plugin: patch
  harness: patch
---

### Fixed

- Standalone `drive-pr` stops classified as `re-armable` (`NOT_SETTLED`, `QUOTA_PARKED`, and `PASS_PERMISSION_REQUIRED`) now replace `jig:driving` with `jig:parked` instead of skipping the label write and leaving `jig:driving` on the pull request; `jig:driving` is reserved for an actively running drive (or a second driver refused while another drives), and its label description and documentation reflect this. Tracker `blocked` projection now reads the canonical ledger class (`exitClass`) rather than the drive's `jig:parked` label override, so `stale` and `re-armable` stops do not move linked issues to `blocked`. **Consumer action:** none.
