### Fixed

- Revoking a Hub host now sends its outstanding effects to the administrator for resolution. The Hub keeps their targets locked until the administrator checks the outcome, even if the host never returns.
- The restore command now upgrades a marked backup written under an earlier Hub schema before replaying the recovery log.
