# Procedure replay: isolation and limits

A maintenance check that is tried on past changes can cheat without meaning
to: the checkout it reads may already hold the fix, the machine around it
holds credentials, and a model asked for a second opinion costs money with
every request. This tool freezes what a check and a model may see of one past
change, runs the check where it can reach nothing else, and lets the host
stop or refuse every paid request. It serves the manual pilot of
[Jig procedures](../../GLOSSARY.md#jig-procedure), where a model acts as the
[judge](../../GLOSSARY.md#jig-procedure) of a check's findings.

It is **experimental**, ships with no release and changes no delivery
decision. [ADR-0032](../../docs/adr/ADR-0032-procedure-permissions.md) sets
the rules, and the [pilot protocol](../../docs/procedure-pilot.md) the limits.
It is the library a study runs on. The
[pilot's procedures](pilot/README.md) are the checks that run on it, and
[`replay.ts`](study/README.md) is the command that runs a study over them. No
study has been run yet, so there is no report of one.

## Can this machine run a check?

```sh
bun tools/procedures/verify-host.ts
```

It tries everything a check must not reach from inside the sandbox, prints
what came of each attempt and ends with the verdict: exit 0 when the machine
confines a check, 1 with the reason when it does not, 2 for a usage error.
Nothing outside the machine is contacted.

The machine needs Linux on x86-64 or arm64, `bwrap`
([bubblewrap](https://github.com/containers/bubblewrap)) allowed to create
user namespaces, `prlimit` from util-linux with a hard core limit above zero
for it to lower, and a systemd user manager with
the cpu, memory and pids controllers. A machine whose kernel hands crashes to
a listening service (a `core_pattern` that starts with `@`) is refused. With
anything missing no check runs. There is no weaker mode.

Freezing a case has a prerequisite of its own, which this command does not
test: Git 2.45 or newer, the first that can be told to fetch no missing object.

## What a replay guarantees

| Step    | Guarantee                                                                                                                                                                                                                                                                                       | Where                                                                            |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Freeze  | Git reads two named commits and nothing else: no ref, working tree, local setting or later commit. The same inputs give the same manifest and digest. A field that is not part of a case, such as why it was chosen, is refused. When Git itself fails there is no snapshot, not a partial one. | `history.ts`, `readers.ts`, `snapshot.ts`                                        |
| Clean   | Evidence, responses and diagnostics are cleared of credentials, addresses and the values the host names. Evidence that loses something is incomplete and is not sent.                                                                                                                           | `sanitize.ts`, `responses.ts`                                                    |
| Confine | A check has no network, host files, inherited variables or descriptors, a bounded scratch directory, and limits on memory, processes and time. When it ends, so does everything it started.                                                                                                     | `confinement.ts`, `launch.ts`, `sandbox.ts`, `seccomp.ts`, `scope.ts`, `pipe.ts` |
| Allow   | The host's grants are read from disk again before each check and twice before each request. A withdrawn grant, or a route or price that changed, ends the run.                                                                                                                                  | `grants.ts`                                                                      |
| Pay     | The worst case is reserved before a request leaves. One that left is charged at the reported usage, or keeps its whole reservation until the usage is known. A crash neither loses a charge nor repeats a request.                                                                              | `spend.ts`                                                                       |
| Judge   | One request with no tools, to the one approved model, never retried. The exact text that would leave is examined last.                                                                                                                                                                          | `prompt.ts`, `judge.ts`                                                          |
| Run     | One case at a time under one deadline, which stops what is in flight. A case without a usable result says why, from the closed list in `contract.ts`.                                                                                                                                           | `run.ts`                                                                         |

## Granting a replay

The host decides in one private file, `procedures/host.yaml` under the Jig
home (`~/.jig` unless `JIG_HOME` names another). It names the repository, what
each procedure instance may do, and the account, model and effort of the
judge. `grants.ts` opens with an example. The account is a pay-per-token
`kind: provider` account of the machine file
([provider accounts](../../design/provider-accounts.md)) with a daily cap and a
price for the model, since otherwise no worst case can be reserved. The
file must belong to you, be writable by you alone and lie outside every Git
working tree. The machine file sets the price and the cap, so it must belong
to you and be writable by you alone as well.

To stop a replay that is running, remove its grant. The next check or
request is refused.

## Limits worth knowing

- **A request is bounded in bytes.** A token covers at least one byte, so a
  request may have at most as many bytes as the protocol allows tokens
  (16,000). That is stricter than the protocol: a larger case is reported as
  too large, although it may have had fewer tokens.
- **A credential of no known shape is found only by its value.** The policy a
  case is frozen under must name the values that matter on this host. Both are
  also found behind JSON escapes, but not behind base64 or URL encoding.
- **An answer with an invisible character is refused**, which includes some
  emoji.
- **A check can read the processor model, memory size and load** from `/proc`,
  which Bun needs.
- **Pipe buffers are counted for the whole user.** A check may hold few files
  open, but while it runs it can still make new pipes of your other programs
  smaller.
- **A store that fails while a request is out** leaves its attempt live and its
  worst case reserved, and the report counts it as unclosed. The next process
  ends it and keeps the reservation until you settle the usage.
- **A killed replay may leave a `jig-check-*` directory** in `/tmp`. It
  holds copies of the check, its inputs and the runtime. On Linux, opening
  another stage as the same user and in the same process namespace reclaims
  private stages whose recorded owner PID no longer exists. Stages with
  missing or unreadable owner records can remain. To clean up leftovers
  manually, stop all procedure runs that share that temporary directory,
  then remove the leftover staging directories owned by your user.

## Tests

`bun test tools/procedures` runs real checks in the sandbox where the machine
allows it and skips those tests with the reason elsewhere.
`JIG_REQUIRE_CONFINEMENT=1` makes that a failure instead, as Jig's own gates
do. No test reaches a model or anything else outside the machine.
