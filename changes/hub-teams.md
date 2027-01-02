---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- Teams on the hub: people who sign in with your company see the shared machines of their own teams. A team names groups of your identity provider and machines, and the administrator sets it on the server with `team <configuration> set`. A group shows its teams' machines when its entry in `groupGrants` says `"fleetScope": "team-scoped"`. Whoever may read a work record still reads the name of the shared machine it ran on, also when that machine belongs to another team. The names of the accounts and runners behind that work stay hidden from somebody who sees only the machines of a team, and no release has teams without that (#5565). Somebody who leaves the group sees the machines no more once they sign in again. A session that is still open keeps them until it ends, at the latest after 12 hours. `doctor` names a team that shows its members less than it says, and one whose stored record is damaged. Before you go back to an earlier release, change `team-scoped` to `none` in `groupGrants`: the earlier release refuses to start with it.
