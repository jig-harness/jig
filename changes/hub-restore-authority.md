---
release:
  hub: minor
breaks_older_readers: true
---

### Security

- **Breaking:** Restoring the installed Hub no longer brings back authority that ended after the backup. `main.js restore` first asks the registry of every configured source whether it is still bound to this Hub, and refuses and names each one that is not. If a registry gives no answer, nothing is restored and the Hub stays closed. It then advances the Hub's authority generation together with the recovery epoch, which ends every earlier attempt, and ends the offers that still waited in the backup. The recovery log gains the table `authority_advance`, and the last argument of its routine `recovery_advance_fence` changes. **Consumer action:** required at machine. Provision the recovery log again in a new PostgreSQL database with the SQL files and grants in the Hub's README, and provision a new Hub database for it. Leave `generation` in the configuration as it is after a restore.
