# Hosted Hub commands

The standalone harness provides `jig hub` for inspecting managed work and
recording operator requests. Use the private viewer origin in `JIG_HUB_URL`
and supply a scoped viewer credential to `JIG_HUB_TOKEN` through your secret
manager. Remote connections use HTTPS. Set `JIG_HUB_INSTANCE_ID` to pin the
profile to a specific Hub instance. Use a human CLI token for operator
requests and a scoped service token for automated reads.

```sh
jig hub work list --repo sample/widgets --json
jig hub work show issue:github.com:1001:12 --json
jig hub snapshot --views inbox,health --json
jig hub thread get w7 t4 --json
jig hub receipt get w7 r3 --json
jig hub fleet hosts --json
jig hub work retry w7 --attempt 3 --expected-revision 42 --key retry-w7-r42 --json
jig hub request show r9 --json
jig hub watch --repo sample/widgets --cursor-file ./work.cursor --jsonl
```

`jig hub api` prints the Hub's answer with its own description of every call
that a token can make, an [OpenAPI](https://spec.openapis.org/oas/v3.1.0) 3.1
document. A program that wants the bare document takes
`jig hub api --json | jq .payload.description`.
`jig hub call <operation> --payload '<object>'` makes any of the calls, by its
`operationId` there:

```sh
jig hub api --json
jig hub call health.totals --payload '{"days":7}' --json
```

A Hub from before this call answers `not-found`.

`jig hub teams list`, `history`, `create`, `replace` and `remove` read and set up
the [teams](../hub/README.md#teams) of the Hub, for a token that names
`teams.configure`. The [steps](../../docs/runbooks/teams-with-an-agent.md) show each
of them with its answer.

`jig hub export` copies what the Hub has and your token may read: work, attempts,
results, usage, health, settings and teams, or those that you name with
`--collections`. The token has to be made for it, with
[`hub.export`](../hub/README.md#an-export).

```sh
jig hub export --collections work,usage > hub.jsonl
```

It writes [JSON Lines](../../GLOSSARY.md). The first line has `"kind":"export"`
and names what is left out, then comes a line for each row, and the last one has
`"kind":"end"` and `"complete":true`. A copy without that last line is
incomplete, and the command has failed. Run it again then: it does not go on
from where it ended.

Tokens and cost, in `usage`, also need `health.read` on the repository, as on the
dashboard. If the token lacks it, the copy has no rows of usage there, and that
does not mean zero. Unless you asked only for other collections, the first and
the last line then have `withheld`, which names the right and the repositories. If you name `usage` and the token has the right
for no repository, the Hub refuses the export.

If the Hub cannot read a damaged record, the copy goes on without it. A line with
`"kind":"left-out"` names the work item, and the attempt if only one is damaged.
The last line then has `"complete":false` with the number in `leftOut`, and the
command fails. Running it again does not help: the
[Hub's log](../hub/README.md#an-export) names the same record for its
administrator. If the item itself or its newest attempt is damaged, the Hub
answers with an error, as it does for the Work page, and the copy ends there.

Titles and labels are copied as people wrote them. If you turn the copy into a
spreadsheet, import those columns as text: a cell that begins with `=` would run
as a formula.

`jig hub --help` lists the commands and flags. Use `--payload` with a
JSON object for typed list filters, sorting or other advanced arguments.
`--json` emits one compact, versioned result. `--jsonl` emits the same
versioned result on one line for a single call, or a stream of records for
`watch`. Watch diagnostics go to standard error.

Use `work hold`, `work release`, `work stop` and `work retry` for
the managed controls formerly sent to a drive. A hold or stop blocks new
work. A stop also ends an agent that is already running, within about a minute.
A hold lets it finish, and nothing is published until the hold is released.
A release names the one hold or stop it lifts with `--hold`. A retry, and a
stop with `--scope attempt`, name the attempt with `--attempt`. Without the
name the command changes nothing and says what there is to name. Use the Hub's Work, Inbox
and thread reads to check its current state. Answer a parked question at
its forge or tracker using the decision the source records. See the
[workflow mapping](../../design/hub-protocol/catalog.md#complete-surviving-dispatcher-action-parity-mapping).

The Hub keeps the text given in `--reason` to explain the request later. Its
administrator can remove the text. Leave out passwords and personal details.
A reason has at most 256 characters on `work retry` and `work stop`, and 512
on `work hold` and `work release`.

## Topics and questions

`jig topic` keeps the work of an agent's session in the Hub as a topic, and
`jig decision ask` asks the person whose agent it is up to five questions there.
Both need a [token that this person made for an
agent](../hub/README.md#a-token-for-an-agent) in `JIG_HUB_TOKEN`. Every other
token is refused, and only the topic's owner sees the topic.

```sh
jig topic write create --title "Where the shelf goes"
jig topic write brief --lead lead-0123456789abcdef --revision 1 --file brief.json
jig decision ask --lead lead-0123456789abcdef --revision 2 --file questions.json
jig topic read resume topic_0123456789abcdef0123456789abcdef --since 3
```

- **One session leads.** *Create* and *lead* print the name of a lead. Its key
  stays in `$JIG_HOME/topic-leads/`, in a file that only your account can open,
  and no command prints it. `jig topic write lead` starts the next session's
  lead and ends the one before.
- **A topic outlives its token.** When the token has ended, the command says so.
  Your person then makes the next one in the dashboard and
  [chooses the topic for it](../hub/README.md#a-token-for-an-agent). Set
  `JIG_HUB_TOKEN`, read *resume* and take the lead.
- **Every write names the revision it read.** If the topic has changed, nothing
  is written. If the outcome of a write is unknown, the command prints a key.
  Run the same command again with `--key`, and the write happens once.
- **Five questions are one call.** They get consecutive numbers, or none does. A
  refusal names each question that is wrong.
- **Reading is short.** *Resume* gives the next act, the counts and the first
  three questions. *Brief*, *history* and *question* are reads of their own.
  *Find* gives up to 20 topics and reads up to 100 titles. If it says `more`,
  run it again with `--after` and the mark in `next`, also when it found none.
- **Answers come back in order.** `jig topic read answers --lead <name>` prints
  what the person answered, changed and said since the last time, and then tells
  the Hub that the session has it. An answer that `changes` an earlier one takes
  its place. *Resume* counts what is `unread`, also when nothing else changed.
  An answer moves the topic on, so a write that has not read it is refused.
- **A person decides.** No command answers a question, shares a topic or marks
  it done. The Hub also says which question needs a signed-in person, whatever
  the agent states.

`jig topic --help` and `jig decision --help` list the options and limits, each
with an example that works as it stands.
`jig hub call` makes none of these calls, because it would print a lead's key.

## Refused hand-ins

The dispatcher log names the host directory that holds a refused hand-in.
On the worker host, read `reason.txt` there and match the numbered copies
to the artifact list in `jig-result.json`. These copies can contain private
repository material. Each directory holds at most 16 MiB of listed files, and
the host keeps the newest 20 directories. Delete one after inspection when its
files are no longer needed. For a failed follow-up, use **Retry follow-up**
on the dashboard work record, or read its revision and its attempt and use `work retry`.

## Receipts and watches

Read the work's current evidence revision before sending a request. Set
`--key` to a stable, caller-chosen idempotency key and keep the arguments
for any retry. If the reply is lost, the same principal can repeat the
same operation, key and payload from another client and retrieve the
original `requestId`. A changed payload for that key fails with
`409 key-reused`. A `request.recorded` response proves acceptance.
Use `request show` to follow the request's disposition.

The watch writes its initial snapshot and complete viewer batches in
order. A split batch can have several records. A non-null cursor on the
last record commits that batch. The CLI flushes the records to standard
output before replacing the cursor file. Keep the same repository filter
when resuming or pass the last committed cursor with `--start-cursor`.
An expired cursor emits `watch.reset` and loads a fresh snapshot.
When the grant is withdrawn, the watch exits with code 3 and discards
its saved cursor. Consumers can see a repeated batch after interruption
and can checkpoint the committed cursor with their own result.

One person can hold eight polls at a time across their watches and tokens.
A watch that finds no free slot retries for a while and then exits with code 6.

| Exit | Meaning |
| --- | --- |
| 0 | Read succeeded or the request was durably recorded |
| 2 | Invalid input or cursor |
| 3 | Authentication, authorization or instance check failed |
| 4 | Incompatible protocol version |
| 5 | Missing work, stale evidence, key reuse or another state conflict |
| 6 | Rate limit, transport, deadline or service failure |

The viewer token lifecycle supports listing a token's metadata and
self-revocation from the CLI. Use a human browser session to issue and
refresh human tokens. A service token is issued by the server's
administrative command.
