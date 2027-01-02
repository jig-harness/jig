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

`jig topic` keeps the work of an agent's session in the Hub as a topic.
`jig decision ask` asks the person whose agent it is up to five questions there,
and `jig task` hands them what only a person can do. All three need a [token that this person made for an
agent](../hub/README.md#a-token-for-an-agent) in `JIG_HUB_TOKEN`. Every other
token is refused, and only the topic's owner sees the topic.

```sh
jig topic write create --title "Where the shelf goes"
jig topic write brief --lead lead-0123456789abcdef --revision 1 --file brief.json
jig decision ask --lead lead-0123456789abcdef --revision 2 --file questions.json
jig task add --lead lead-0123456789abcdef --revision 3 --file task.json
jig topic wait --lead lead-0123456789abcdef
jig topic read resume topic_0123456789abcdef0123456789abcdef --since 3
```

- **One session leads.** *Create* and *lead* print the name of a lead. Its key
  stays in `$JIG_HOME/topic-leads/`, in a file that only your account can open,
  and no command prints it. `jig topic write lead` starts the next session's
  lead and ends the one before. The new session gets the answers that no
  session has read yet in the same reply, a hundred at most. If there are more,
  `say` names the command for the rest. The old one can write nothing more, and
  each refusal says since when another one leads.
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
  After going back to an older Hub, a topic can hold an entry that only the newer
  one knows. The history leaves it out and says so in `leftOut`. With `no-answers`
  the topic takes no answer until the newer Hub is back. With `nothing-open` all
  that the entry changed of what is open already shows here, for example a question
  that was withdrawn, and answers go on.
  *Find* gives up to 20 topics and reads up to 100 titles. If it says `more`,
  run it again with `--after` and the mark in `next`, also when it found none.
- **Answers come back in order.** `jig topic read answers --lead <name>` prints
  what the person answered, changed and said since the last time, and then tells
  the Hub that the session has it. An answer that `changes` an earlier one takes
  its place. *Resume* counts what is `unread`, also when nothing else changed.
  An answer moves the topic on, so a write that has not read it is refused.
- **An answer from the chat counts once it is reported.** People often answer
  where they talk with the agent. The leading session then records that with
  `jig topic write report --lead <name> --revision <revision> --file <file>`:
  the person's message as they wrote it, or `"pressed":true` for an option in
  the agent's own dialog, and one option for each question that it answers.
  The person sees that the agent reported it, with the quoted message, and
  changes it with one press. A report answers no protected question and changes
  no answer that is there. The reply names in `left` what it did not record, and
  why. Leave out a question when the message does not say which option is meant.
- **Waiting costs no model time.** A session that can go no further starts
  `jig topic wait --lead <name>` as its last act. It is one process with one
  open request to the Hub. When it ends, an agent program that continues a
  session at the end of a command goes on with the answers. See
  [how a wait ends](#how-a-wait-ends).
- **A person decides.** No command answers a question for them, shares a topic or marks
  it done. The Hub also says which question needs a signed-in person, whatever
  the agent states.

`jig topic --help`, `jig decision --help` and `jig task --help` list the options and limits, each
with an example that works as it stands.
`jig hub call` makes none of these calls, because it would print a lead's key.

### Tasks for a person

`jig task add` hands your person something that only a person can do. It stands
under *Tasks* in their Inbox, and ends when they press *Done* there.

- **Say what you know.** `title` and `steps` are needed. The place, the minutes,
  whether a phone is enough, how one sees that it worked and what stands still
  until then are shown as "not stated" when you leave them out.
- **Done is the person's word.** Jig checks nothing, and no command says it for
  them. Look for yourself. If it is not so, `jig task reopen 2 --reason "…"` opens
  the task again and shows your reason. Both words of the person and the reason
  stay in the history.
- **What waits.** `--blocks D4,T3` names the open questions and tasks that wait
  for this task, and `--after D1` what this task waits for. A question that waits
  can be answered once the task is done or withdrawn. When you open the task
  again, an open question waits again, and an answer already given stays.
- **Waiting.** `jig topic wait T2 --lead <name>` ends when the task is done, once.
  A finished task is no answer to a question, and `say` names it as a task. A Hub
  from before tasks says that it does not know them.
  `jig topic read answers` prints it like an answer.
- **Never ask for a secret.** Say where the person puts it. A step, a reason and
  the person's words are refused when they hold something in the form of a known
  token.
- **A hundred are open at most.** At that limit the Hub takes no further task
  and opens none again.
- **Numbers go on.** `jig topic write create --first-task 41` begins above the
  numbers that an older list gave out. A number is never used twice.

### How a wait ends

`jig topic wait` prints one line of JSON: `end`, `say` with the next act, and in
`entries` what your person said that no session has read yet, a hundred at most.
The exit code tells the ends apart.

| `end` | Exit code | When |
| --- | --- | --- |
| `answered` | 0 | Three minutes after the last thing your person said or did (an answer, a message, a request for an explanation, a finished task), so that several in a row come back together. A wait for named questions and tasks (`jig topic wait 3 T4 --lead <name>`) ends at once when none of them is open any more and your person said something new about one. |
| `questions-ended` | 20 | No question or task is open any more, and there is nothing new from your person about one: it was withdrawn, has expired or was closed. What your person said to other questions is not printed and stays unread, and `say` tells how to read it. |
| `time-limit` | 21 | 30 seconds before the token ends, after 24 hours, or after `--for <minutes>`. Act on the `entries` first. The same command goes on where this one stopped. |
| `lead-lost` | 22 | Another session leads the topic. |
| `access-lost` | 23 | The token was revoked, or the person lost the access. Nothing of the topic is shown. |
| `archived` | 24 | The person archived the topic. What no session has read is kept, and is there again if they take the topic back. |
| `cancelled` | 130 or 143 | Ctrl-C or SIGTERM. |

A wait that never began is refused like every other command, on standard error.
That includes a Hub that could not be reached at the start, for two minutes or
for as long as `--for` says, if that is shorter. Once
the wait has begun, a Hub that is away or restarts does not end it, and the time
limit holds without the Hub. An answer that comes after the end is kept for the
next wait, the next read or the next session.

The Hub counts an entry as read only after the command has printed it and
confirmed receipt. If the command is killed before confirmation, the next read
shows the entry if it is still unread. When the Hub is away just then, the
command tries for at most two minutes more, also past `--for`.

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
