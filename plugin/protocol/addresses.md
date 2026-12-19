# Addresses

Version 1 · provisional, moved by [plan item 36](https://github.com/jig-harness/jig/issues/539), [plan item 42](https://github.com/jig-harness/jig/issues/541)

An address identifies a station holding work in a repository. A reader that
forms or compares addresses uses the station and key definitions below.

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
outside a checkout and requires no forge or tracker login.

Every answer prints an address in full: the repository as `owner/name`, a
pull request's key after `#` without a second one, an item key as the
tracker writes it. A program that compares addresses compares that form.

A malformed address, an unknown station, a short name that names no
repository or two, an address that leaves its repository out outside a
checkout, and a key not in its station's form are each refused as a usage
error (exit `2`), with a reason; the reason for a malformed address or an
unknown station lists the valid stations.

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
