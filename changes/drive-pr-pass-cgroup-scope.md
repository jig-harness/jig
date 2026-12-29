---
release: patch
---

### Fixed

- On Linux, `drive-pr` drives started outside a systemd user service (such as from a plain shell, an SSH session, CI, or WSL with systemd) now run each pass in its own transient systemd user scope (`systemd-run --user --scope --collect`) after a bounded user-bus check. Unrelated same-UID Docker containers and other SSH sessions outside `user@<uid>.service` no longer trigger `LIVENESS_READ_FAILED`, while detached pass helpers that drop `JIG_DRIVE_PASS_TOKEN` inside the scope still hold the drive's locks without killing long-lived daemons that previously survived.
- When a Linux drive runs without a pass scope — including drives already inside a systemd user service (such as the dispatcher's unit) or hosts without an active user bus — the `/proc` ancestry scan now rules out unrelated SSH helpers under an older shared foreign-UID daemon while keeping pass orphans adopted by `systemd --user` fail-closed. Foreign Docker containers beside a drive inside a systemd user service remain fail-closed until part two.
