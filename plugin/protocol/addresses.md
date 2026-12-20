# Addresses and the verbs of `jig send`

Version 1 · provisional, moved by [plan item 36](https://github.com/jig-harness/jig/issues/539), [plan item 42](https://github.com/jig-harness/jig/issues/541)

An [address](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
names one [station](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
of the execution line (one fixed step a piece of work passes through) on one
piece of work: the pick-up of a tracker item, the drive of a pull request,
the follow-up of a merged one, or a repository's
[steward](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md). `jig
ask <address>` answers where that station stands, and `jig send <address>
<verb>` tells it what to do. A steward address takes `jig send`'s `start`.
A provider account address takes `retest` or `clear` on its dispatcher host.
`jig ask` reads an account's credential status from the newest tick's line
and refuses steward addresses as a usage error. This
chapter is for a program that forms addresses or sends verbs: a dashboard,
a chat bridge, a workspace app, a script of a repository's own.

An address is derived from the records the station leaves, never declared,
so nothing registers one and an address nobody holds is still valid: for
the stations `jig ask` answers, it answers
that nobody holds it
([ADR-0014](https://github.com/jig-harness/jig/blob/main/docs/adr/ADR-0014-addresses-are-derived-and-requests-are-records.md)).

## The form of an address

An address is `station@owner/name#key`, such as `drive@jig-harness/jig#456`:

- **The station** is one of the stations listed below.
- **The repository** is `owner/name` as the
  [forge](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) (the
  service that hosts the repository and its pull requests) writes it. On
  input its short name is accepted where the machine's dispatch file lists
  exactly one repository of that name (`drive@jig#456`), and it may be left
  out inside a checkout of the repository, which then names it
  (`drive#456`).
- **The key** is the piece of work, in the form its station's key takes: a
  pull request's number, with or without a leading `#`, or the tracker's
  item key as the tracker writes it (`#12` on GitHub Issues, `ENG-4` on
  Linear or Jira). Some shells give `#` a meaning of its own, so the key may
  also follow as a second argument: `drive@jig 456`. A station whose key
  the table below gives as none (`steward`) names the repository alone,
  `steward@owner/name`, and an address that adds a key to it is malformed.

A provider account uses `account@host#name`, where `host` is literal and
`name` is the account's name in the local machine file. This address works
outside a checkout and requires no forge or tracker login. Asking the
address reads the newest credential need, or reports the account idle.
A re-test runs
the credential command at the dispatcher's next tick without waiting for
the account's automatic retry time. Clearing removes the credential need
and its wall at the next tick. A later request for the same account
replaces an earlier request the tick has yet to read.

Every answer prints an address in full: the repository as `owner/name`, a
pull request's key after `#` without a second one, an item key as the
tracker writes it. A program that compares addresses compares that form.

A malformed address, an unknown station, a short name that names no
repository or two, an address that leaves its repository out outside a
checkout, a key not in its station's form, and a `pickup` key with no
checkout on the machine to name its tracker are each refused as a usage
error (exit `2`), with a reason; the reason for a malformed address or an
unknown station lists the valid stations. The exceptions are `assign` and
the `hold` and `release` of a `pickup`: each resolves its address without
checking the key against the tracker, and refuses a key the tracker does not
know afterwards, as an operational refusal (exit `1`), not a usage error.

## Stations

A reader that meets a station this table does not list refuses the address.

<!-- protocol:generated source=plugin/shared/address.ts#STATIONS -->

| Station | Its key | Meaning |
| --- | --- | --- |
| `pickup` | the tracker's item key | The pick-up of a tracker item: held by the session that claimed the item to start its work |
| `drive` | the pull request's number | The drive of a pull request: the driver that runs its review rounds, whether a dispatched re-arm or takeover or one armed by hand |
| `followup` | the pull request's number | The follow-up of a merged pull request: the pass, a dispatcher's tick or a person's run, that settles what the merge still owes |
| `steward` | none: the address names the repository alone | The steward of a repository: held by the judgment pass its owner host's dispatcher started for it, one at a time |
| `account` | the provider account's name in the local machine file | A provider account on the local dispatcher host, addressed as account@host#name. The dispatcher reads credential requests on its next tick |

<!-- /protocol:generated -->

## The verbs of `jig send`

`jig send` writes one record of a kind the line already reads, and exits;
the record's reader acts on it at its next run. A verb this table does not
list, a verb sent to a station its row does not name, and arguments the verb
does not take are each refused as a usage error (exit `2`). A person's
command is refused, with exit `1`, in a session the line started (a
dispatched launch, or a drive's pass, which carries `JIG_LAUNCH`); the
mailbox directives are not a person's commands, and such a session may send
them. `--dry-run` shows what a verb would write without writing it.

<!-- protocol:generated source=plugin/send/lib/verb-values.ts#SEND_VERBS -->

| Verb | Arguments | To | A person's command | Meaning |
| --- | --- | --- | --- | --- |
| `assign` | — | `pickup` | yes | Hand the item to the line: assign it to the factory identity and, when it is in no dispatch state, move it into the first one, for the dispatcher's next tick to pick up |
| `accept` | — | `pickup` | yes | Request a fresh epic acceptance review for the current children and description. The owner host reads the request on the epic and starts its enabled epic-accept stage when ready |
| `drive` | — | `drive` | yes | Ask for a drive on a pull request that has none: the drive command label, which the dispatcher's next tick arms a drive for |
| `rearm` | — | `drive` | yes | Ask for a stopped drive to be re-armed by binding the request to that stop and adding the rearm command label |
| `withdraw-rearm` | — | `drive` | yes | Withdraw a pending re-arm request and remove its rearm command label |
| `hold` | `[--until-merged <PR> \| --until-closed <ITEM>] (pickup only)` | `drive`, `followup`, `pickup` | yes | Keep the line off a pull request with the hold command label, or keep a tracker item out of pickups and batches with a hold on its dispatcher host |
| `release` | — | `drive`, `followup`, `pickup` | yes | Withdraw the pull request's hold label or the tracker item's hold on its dispatcher host |
| `answer` | `<key> <text> \| <key> --approve\|--choose <option> [--note <text>] [--decision <digest>] \| --all --approve [--decision-set <token>] \| [<key>] --all --choose <option> [--note <text>] [--decision-set <token>]` | `drive`, `followup`, `pickup` | yes | Answer a parked question or a need's decision by approving or choosing one of its options. A drive also takes free text and bulk answers. Use --all --approve for every eligible recommendation or --all --choose for one shared decision. Give a key when several decisions offer the option. A real structured answer needs the digest shown by --dry-run unless the park predates digests. Both --all forms require the dry run's set token to send. The re-arm or the dispatcher's next tick reads one comment per item |
| `start` | — | `steward` | yes | Ask the dispatcher of the host that owns the repository to start one steward pass on its next tick, whatever the judgment backlog holds: a request kept on that host, refused, with the rule named, while a steward pass holds the repository or the host's hourly steward budget is spent |
| `retest` | — | `account` | yes | Ask the local dispatcher's next tick to run the provider account's credential command without waiting for its automatic retry time. This makes no model call |
| `clear` | — | `account` | yes | Ask the local dispatcher's next tick to clear the provider account's credential need and credential wall |
| `quota-failure` | `--consumer <name> [--window <window>] [--reset-at <iso>] [--reason <text>]` | `account` | no | Report that an outside consumer sharing the local account failed on its quota: writes a report under the dispatch state that walls the account until the reported reset (or wall_backoff) and raises an urgent shared-account-quota need |
| `pause` | — | `drive` | no | Pause a running drive at its next round boundary: a directive in the mailbox of the working tree that holds the drive on this machine |
| `resume` | `<hold-push\|pause\|stop>` | `drive` | no | Withdraw the mailbox directive it names, so the drive goes on past it |
| `stop` | — | `drive` | no | Stop a running drive at its next round boundary: a mailbox directive |
| `hold-push` | — | `drive` | no | Hold a running drive's pushes: a mailbox directive the driver checks before each push |

<!-- /protocol:generated -->

What each verb checks before it writes, which record it writes and who
reads it are in
[the plugin's README](../README.md#telling-a-station-what-to-do).
