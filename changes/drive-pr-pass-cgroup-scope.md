---
release: patch
---

### Fixed

- On Linux, `drive-pr` drives started outside a systemd user service (such as from a plain shell, an SSH session, CI, or WSL with systemd) now run each pass in a group of its own (systemd scope via `systemd-run --user --scope --collect`) after an asynchronous, bounded user-bus check before the final pre-spawn checkpoint. Unrelated same-user Docker containers and other SSH sessions outside `user@<uid>.service` no longer trigger `LIVENESS_READ_FAILED`, while detached pass helpers that drop `JIG_DRIVE_PASS_TOKEN` inside the scope stay `unknown` and hold the drive's locks without killing long-lived processes.
- When a Linux drive runs without a pass scope — including drives already inside a systemd user service (such as the dispatcher's unit) or hosts without an active user bus — the process scan as before now also rules out unrelated SSH helpers under an older shared different-user daemon while keeping pass orphans adopted by `systemd --user` fail-closed. Foreign Docker containers beside a drive inside a systemd user service remain fail-closed until part two.
- Active pass identity (and the pass scope once entered) is recorded on the drive locks while a pass runs and cleared on clean settlement, so a takeover or re-arm after a `SIGKILL` of the driver stays blocked until the pass and any detached helper in its scope exit.
