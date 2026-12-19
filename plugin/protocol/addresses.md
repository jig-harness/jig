# Addresses

Version 1 · provisional, moved by [plan item 36](https://github.com/jig-harness/jig/issues/539), [plan item 42](https://github.com/jig-harness/jig/issues/541)

An address identifies a station holding work in a repository. A reader that
forms or compares addresses uses the station and key definitions below.

<!-- protocol:generated source=plugin/shared/address.ts#STATIONS -->

| Station | Its key | Meaning |
| --- | --- | --- |
| `pickup` | the tracker's item key | The pick-up of a tracker item: held by the session that claimed the item to start its work |
| `drive` | the pull request's number | The drive of a pull request: the driver that runs its review rounds, whether a dispatched re-arm or takeover or one armed by hand |
| `followup` | the pull request's number | The follow-up of a merged pull request: the pass, a dispatcher's tick or a person's run, that settles what the merge still owes |
| `steward` | none: the address names the repository alone | The steward of a repository: held by the judgment pass its owner host's dispatcher started for it, one at a time |
| `account` | the provider account's name in the local machine file | A provider account on the local dispatcher host, addressed as account@host#name. The dispatcher reads credential requests on its next tick |

<!-- /protocol:generated -->
