# Resource collection

Agent sessions leave scratch directories and tool state on a developer
machine. A collector needs evidence that their owners have finished before it
removes anything. `jig gc` reports that evidence, refuses uncertainty, checks
again before collection, and leaves a receipt for every run.

It is a command of the installed [standalone harness](../../../README.md#the-standalone-harness): a
single program that needs no hub, plugin or network, and that does not check
the installed set on each start. It exits 0, 1 or 2. A checkout's Bun preloads
and environment files never run before collection, because the program is
compiled.

```sh
jig gc
jig gc --repo <repository> --kind scratch --json
jig gc --collect
jig gc receipts
jig gc install --repo <repository>
jig gc --help
```

The daily job's state and the collection's own checks appear in `jig status`
and `jig doctor` (the `gc:*` checks cover the machine file, the fixture
registry, the free inodes of the state folder, the admission tokens, that the
program the job names exists, and the last run). `jig gc --help` and
`jig gc install --help` list each form's options, and `jig completion <shell>`
prints a completion script for bash, zsh, fish, PowerShell (`pwsh`) or Nushell
(`nu`).

`jig gc install` prints a preview. Repeat with `--yes` to confirm the
bounds and write the machine entry and daily scheduler job. The job runs the
installed harness program, so the command needs an installation that verifies
and refuses, with the reason, when there is none. `jig gc install
--uninstall` removes this repository's entry; the job stays while any
repository or machine kind remains. `jig gc install --uninstall --machine`
removes every entry and the shared job. Neither removal checks the
installation, since removing withdraws authority. Each operation previews
before `--yes`. A checkout can run reports; scheduling requires an installed
program that a worktree reaper cannot remove. Inside a managed worker, `jig gc`
is refused.

The repository declares kinds in `.config/jig.yaml`. The machine file
controls the schedule, retention and longer idle guards. Collecting runs
fetch the declaration from the install-recorded base branch and remote URL,
refusing when a URL rewrite rule redirects that URL; only the intersection
with confirmed install bounds is authorized. After upgrading to a version
that adds a regenerable-path default, every existing installation must preview
and confirm `jig gc install --repo <repository> --yes`, even without changing
its repository configuration: older installed bounds deliberately grant no
authority for that new default. A confirmed `worktrees` kind
covers the agent tool's directory in the clone's primary checkout
([below](#worktrees-an-agent-tool-makes)) and the process runtime's derived runs root ([below](#worktrees-the-process-runtime-makes)), as well as the confirmed roots. Git hooks and the file-system
monitor are disabled for these calls; transport and credential settings the
user configured (an SSH command, a credential helper) apply as they do to the
user's own fetches. See
[configuration](../../../../plugin/CONFIGURATION.md#gc).

| Kind         | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tool-state` | Runs drive-pr's state reaper in report mode for each configured clone: the files a clone keeps beside the drive's database that the reaper would retire. Receipts retain its full per-family proof. See [expired drive state](#expired-drive-state) for the collection boundary.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `scratch`    | Inventories only declared directory prefixes. Owner records include captured process creation identities; a live owner anywhere in the subtree keeps the root. Where the identity cannot be captured (no readable process table), the record says so and the root is kept as unverified. Missing ownership is a finding. Registered test scopes can be collected only when their persistent registration proves every holder gone; incomplete registrations and other scratch remain report-only.                                                                                                                                                                                                                                                                                                                  |
| `worktrees`  | Reports Git changes, hidden index flags, operations, pull request state, remote commit coverage, process holders and idleness. The primary checkout and paths outside declared roots are excluded, except the worktrees an agent tool makes inside the clone ([below](#worktrees-an-agent-tool-makes)) and the process opener's runs root. Ignored local content needs preservation evidence unless a rule accounts for it ([below](#ignored-content)); the receipt lists every path set aside and the rule that set it aside. A worktree [Orca](https://www.onorca.dev) manages is marked `runtime: orca` and collected through Orca ([below](#worktrees-orca-manages)); an agent tool's worktree is marked `runtime: agent-tool` and collected with git; a process opener's worktree is marked `runtime: process` and collected with git under shared session admission; other worktrees can only be collected under [declared inactive roots](#worktrees-from-inactive-openers). A worktree the run keeps can lose the content rules prove rebuildable, and the receipt measures the space kept worktrees hold ([below](#pruning-kept-worktrees)). |
| `receipts`   | Machine kind; removes receipts past retention while preserving the latest completed report for each repository and kind. Unfinished receipts and runs whose inventory failed never take that place. Removes the one-time archives of collected worktrees' ignored content past the same retention.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `orca-terminals` | Machine kind, planned when the machine entry names Orca's command (`orca.command`); closes [run tabs](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) whose run was killed before it closed its own tab, and parked run tabs nobody returned to ([below](#run-tabs)). |

Scratch creators use `shared/gc-lock.ts` to hold shared admission while
creating a scope and writing its owner record. Collectors take exclusive
admission across the final proof and removal. Each admission token holds its
creator's [process identity](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
(`shared/liveness.ts`). A token is never stolen on age. A collector removes
a creator's token, and says so in its log, when the token's own record names
this host and the host proves its process gone: no process has that pid with
that start time, or the host restarted since. The scratch kind's collector
likewise takes over a `writer` file left by a collector that was killed, on
the same proof; every other kind refuses it. The next collection proves every
scope again before it removes anything. A token that may still be held always blocks
collection: one that is alive, one with no record, one written before records
named a host, one from another host, and one whose host's process table
cannot be read. The refusal names the creator and why it counts as gone.
Such a token that is known gone, or that has stood for thirty minutes with its
holder unknown, is reported by `jig doctor` (the `gc:admission-tokens` check), which names the
token; a person inspects its holder and removes the file only once no process of that holder can still run.
The process worktree opener uses the same protocol.

The process-holder check asks `lsof` which processes have files open under
the worktree. `lsof` warns about every mount it cannot read, whatever path
it was asked about (a desktop's document portal, a container's mounts), and
exits 1 for those warnings whether or not it also listed processes. A
process listed by a run that completed, untruncated, is a holder, whatever
its exit status or its warnings, and the worktree is kept as live. With no
process listed, exit status 1 and only warnings about mounts that neither
hold the worktree nor lie inside it read as not held; the same warnings
under another exit status leave the holders unknown. A warning about the worktree's own mount or one inside
it, anything else `lsof` reports as an error, a run that was killed, timed
out or cut off, or an exit status that is no listing leaves the holders
unknown and the worktree `unverified`; the reason names which.

An idle login shell in an Orca terminal holds its worktree like any other
process. A shell at its prompt and a shell whose builtin waits for input (such
as `read`) look the same in the process table, and Orca's reports do not say
which of the two a terminal is in, so gc never treats such a shell as idle.
When every listed process is a login shell directly under an Orca terminal
host, holds only its working directory, sleeps in the foreground of its
terminal and has no live child process, the reason names them by process ID and
command line, so a person can check their terminals and close the idle ones.
The reason names at most five shells and counts the rest. After closing idle
terminals, run the report again to see which processes still hold the tree.

### Worktrees from inactive openers

Use `gc.inactive_worktree_roots` for directories whose opener has been retired
or otherwise cannot start new sessions there. Each entry must name a physical
directory also listed in `gc.worktree_roots`. The base branch and the
confirmed machine installation must both name the root before collection can
act. The drive refuses to create a checkout inside any inactive root, and to
drive a checkout it finds there (the tree holding the pull request's branch,
the tree its record names, or the session's own tree), since the collector may
remove it without the drive's admission. Keep an active destination first in
`gc.worktree_roots` if the drive should create worktrees for this repository.
With no opt-in, eligible worktrees from unsupported managers are report-only.

Before reactivating a root, pause scheduled collections and prevent manual
collections. Remove the opt-in from the base branch and the machine's bounds,
then wait for any collection that already loaded the old bounds to finish.
Resume the opener and collections once both conditions are met.

The collector still requires the usual pull request, commit, file, process,
and idle evidence. Worktrees known to Orca, the process opener or the agent
tool keep their existing handling. For an eligible worktree under an inactive
root, the collector takes exclusive worktree admission, uses the base branch's
remove hook, checks that the worktree is still in scope and has no process
holder or newly registered owner, and removes it with Git without forcing.
This removes the Git worktree. Records in the retired manager remain with
that manager. A worktree under an inactive root never gets the one-time
archive of [worktrees made before marking](#ignored-content): its retired
opener never marked its files, so ignored content no rule accounts for keeps
the worktree in place.

### Pruning kept worktrees

Most worktrees a run keeps are kept for ignored content no rule accounts for,
not for anything in their checkout. Such a worktree can still lose what a rule
proves rebuildable, and keep its checkout and everything else:

- a dependency directory (rule `dependency`), rebuilt from the root
  `package.json` and the tracked lockfile;
- a path in `gc.regenerable_paths` (rule `regenerable-path`), from the base
  branch within the installed bounds;
- a directory carrying a cache directory tag (rule `cache-tag`).

Nothing under `.context/` is pruned, tagged or not: Jig's working records,
such as the drive's mailbox and the intent chain, live there. Nothing a
`gc.verified_files` rule covers is pruned, nor a path holding one. A
verified file, a drive handoff, a tracked link and every path no rule
accounts for stay.

Only a worktree whose proof is a `finding`, or eligible but report-only, is
pruned; a live or unverified checkout keeps everything. A `finding` kept for
its content still asks history: an open pull request, commits outside remote
branches, a merged pull request's head and the base, or history that cannot
be read keep every file, named under `details.keptBy`. The worktree must also
have no uncommitted or index-hidden changes and no Git operation, and must
have been idle for the pruning guard: the machine's `gc.prune_idle_days` (7 to
365; 0 turns pruning off), or the `worktrees` idle guard when unset. A report
run names the paths a collecting run would prune under
`details.prune.targets`, each with its rule, or the reason they stay under
`details.prune.protected`; it deletes nothing. A collecting run checks again
under the `worktrees` lock: the same commit and branch, still idle and
unchanged, each path still listed as ignored and proved rebuildable by the
same rule, and no process holding the tree. The receipt records that pruning
started before anything is removed. Each path is then removed by name from
inside its parent directory, which the collector enters one real directory at
a time, checking each is the directory it inspected and lies inside the
worktree. The removal follows no link, and replacing a directory above the
path with a link cannot redirect it; a path below a link or outside the
worktree is skipped. A removal cut short leaves the rest of the path in place,
still ignored and rebuildable, for a later run. One run spends at most 20
minutes checking kept worktrees for pruning; the rest wait for the next run,
which finds nothing left to prune in the worktrees already pruned. The
receipt's `details.pruned` lists what it removed and what it skipped.

Pruning cannot exclude writers either, so a process that starts in the
worktree during pruning can lose a write. It touches only content the rules
prove rebuildable, so what such a write loses can be rebuilt as well.

**Space kept worktrees hold.** The receipt measures each kept worktree's
allocated blocks (`details.space`: its allocated bytes, and those under the
paths it would prune) and records totals across the run on the kind's entry
(`space`): the kept worktrees measured, their allocated bytes with each
hard-linked file counted once, the bytes of files with more than one link
(`sharedBytes`), and the bytes pruning would free (`reclaimableBytes`). A file
counts as freed only when every one of its links is inside a path to prune, so
a package store or another worktree sharing its blocks keeps it out of the
total. Each walk stops after 30 seconds and the run's after 10 minutes; the
totals then name how many worktrees were not fully measured.

### Expired drive state

The `tool-state` kind always reports. The reaper takes its lock only for
deletion. Drive processes can still open or update the files
after the reaper checks them. Collection would need the state creators to
hold shared admission across every use, so the collector keeps the files.

### Ignored content

Ignored content is the one part of a worktree git cannot give back: an
environment file or a note may be the only copy. A worktree with ignored
content no rule accounts for is a `finding`, and its reason names the paths.
A rule accounts for content through a rebuildable dependency, a mark the
writer left, or a repository declaration:

- **`dependency`**: a detected package manager's dependency directory
  (`node_modules`, wherever it sits in the tree), rebuilt from the root
  `package.json` and the tracked lockfile; listed as `rebuildable`.
- **`regenerable-path`**: a literal path in `gc.regenerable_paths`, read from
  the base branch and bounded by the installed declaration. It covers only
  that path and its descendants. The default is `[.fallow]`, the unused-code
  tool cache Jig's gates create. An explicit list replaces the default; add
  a build output such as `dist` only when it can be rebuilt. Refresh the
  installed collector after widening this list. Existing installations must
  also refresh after upgrading to a version that adds the default. Absolute paths, traversal,
  globs, Git metadata and `.context/` outside `.context/scratch/` are refused.
- **`verified-file`**: one ignored regular file whose bytes passed a
  check under [`gc.verified_files`](#content-verifiers). The receipt lists
  each attempted check under `details.verifiedFiles`.
- **`cache-tag`**: a directory holding a `CACHEDIR.TAG` file that starts with
  the [cache directory tag](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
  signature. Other tools tag their caches this way, and so do Jig's scripts
  for the working directories they keep under `.context/` (the drive's
  mailbox, foreground waits, intent chains, refocus state).
- **`jig-scratch`**: `.context/scratch/`, where Jig's procedures write the
  files they never need again.
- **`process-context`**: ignored content under `.context/` in a checkout
  owned by a dispatched session, which no other rule accounts
  for: the loose working files and directories its agents write there
  (gate output, message drafts, thread lists, closing reports), with no
  mark needed. Retained paths are `.context/unfiled/` for failed tracker
  writes, `.context/facet-move/` for rollback records,
  `.context/scout-findings.md` for findings awaiting a tracker comment,
  `.context/decide/` and `.context/explain/` for the sources of decision
  and explainer sheets, the only copy when the tracker could not hold the
  sheet, `.context/intent-chain/` for the pinned intent chain and
  `.context/red-team/` for a red-team run's plan and findings. These paths
  keep a dispatched checkout in place, including when a legacy archive
  would otherwise allow removal, and so does a path under `.context/` that
  cannot be read. The set-aside files are removed with the worktree, not
  archived, so a tree created before marking began loses its loose
  `.context/` files instead of having them copied first. The rule applies
  to the process runtime alone: in any other worktree, loose `.context/`
  content still needs one of the rules above.
- **`drive-handoff`**: a drive's handoff (`.context/pr-drive-<PR>.md`) that
  carries the machine block the drive writes in its first lines. Its
  narrative part is the drive's notes on rounds of a pull request that is
  merged or closed by the time gc removes the worktree.
- **`tracked-link`**: a symbolic link whose target, resolved without leaving
  the worktree, is a file or directory Git tracks in that worktree at its
  HEAD, such as a second agent's skills folder linked into the tracked one.
  The link holds no data, and its target comes back with a checkout. A link
  to an ignored or untracked path, out of the worktree, or to nothing is
  content no rule accounts for.
- **`empty`**: a directory with nothing in it.

A link is never followed for a mark, so a link named like a marked
directory, or a tag that is a link, marks nothing. Ignored content outside
these rules needs preservation proof. The
receipt's `details.setAside` lists each path a rule set aside with its rule,
and `details.rebuildable` the dependency directories.

**Worktrees made before marking.** Marking covers what was written after
Jig's procedures began to mark their working files, so a worktree made
earlier holds unmarked files of the same kind. The first run of a `jig gc`
that knows the marks records the time in `~/.local/state/jig/gc/marking-since`;
a worktree whose creation (the time of its `commondir` file in git's
administrative directory) is older than that gets a one-time archive instead
of the veto, except under an [inactive root](#worktrees-from-inactive-openers). Right before removal, after the remove hook, the park and the
last registry read, gc copies the ignored content no rule accounts for into
`~/.local/state/jig/gc/archives/<date>/<archive>/`, links as links, checks
that the copy holds as many entries and bytes as the source, and writes the
archive's manifest beside it. A worktree whose content is larger than
`gc.archive_max_bytes` (64 MiB by default; 0 archives nothing), whose
creation time cannot be read, or whose copy fails or does not match, is
kept. A report shows the planned archive in `details.archive` and its
reason; the receipt of a collected worktree names the archive's path. Archives expire with
the receipts: the `receipts` kind removes one once `gc.receipts_days` have
passed since it was written (by its manifest, or by its day directory when
the copy was cut short before the manifest).

### Content verifiers

Use `gc.verified_files` for ignored files that can hold either generated
output or local work. For example, `gc.verified_files` can map
`build/generated.bin` to `/opt/build-tools/verify-generated`. The verifier
must resolve beneath one of the machine's trusted installation roots
(`verifier_roots` in [the machine's collection
policy](../../../../plugin/CONFIGURATION.md#the-machines-collection-policy)). Those roots
must be writable only by the machine: a checkout of any repository can change
independently of the machine's policy, so the root's own protection is what
keeps checkout content from supplying or authorizing a verifier. As a second
check, a verifier whose path has a Git checkout marker in an ancestor — a
`.git` directory or the `.git` file a linked worktree or submodule has — is
refused, whichever repository owns it. That check cannot recognize a working
tree that reaches an external Git directory through `core.worktree` or
`GIT_DIR`/`GIT_WORK_TREE`, because such a tree carries no marker; keep
checkout content out of an installation root instead. The verifier file
itself must be protected the same way: owned by the collector's account or
root, writable by neither group nor others, and carrying no other hard link.
A checkout can hard-link a file it may write and change the executable
through the alias, so the root's protection has to reach the file's contents
and aliases, not only its path; every directory from the trusted root down to
the file must also be the machine's own and writable by no group or other,
and every directory above the trusted root, up to the filesystem root, must
be the machine's own and either writable by no group or other or sticky (as
`/tmp` is), so no other account can rename the root, or a directory leading
to it, and put another path in its place. A file that fails these checks is
refused.
Its path must be absolute and canonical, without symbolic links. Jig then
opens the file once, checks those protections on that open object, copies its
bytes into the private temporary directory, and checks that the copy left the
object unchanged; it runs that copy, never the authorized pathname again, so
replacing the file or its directory after the checks cannot change what
executes. Mode-bit checks establish that protection on Linux only; on other
platforms — including macOS, where access-control lists can grant write or
directory permissions independently of mode bits, and Windows — a verifier is
unavailable rather than trusted unchecked. A verifier that resolves
nowhere trusted is unavailable, which keeps the worktree.

Only an exact file-and-verifier pair in both the fetched base configuration
and the machine's installed bounds can run. A report for the installed
repository fetches the same base when verifying files. Checkout configuration
can identify a file that needs protection but cannot authorize a verifier.

Jig runs its private copy of the executable in a private temporary directory
with one argument, the absolute path to a read-only copy of the ignored file's
bytes. Standard input is empty. The environment includes temporary-directory
variables and a system-only `PATH`. Verifiers can name other trusted tools by
absolute path. Treat the copy as untrusted data and compare it against
independently trusted inputs. Exit zero only when the file can be reproduced,
exit one when it cannot, and use any other exit code for an error. Output is
excluded from receipts.

A file larger than 256 MiB or a check that exceeds the shared 30-second
verification window per worktree keeps the worktree. Missing authorization,
errors, inconclusive checks, directories, and symbolic links at the file or
one of its parents also keep it, even when a broader disposal rule or archive
would otherwise allow collection.

**Verified content is preserved.** No mechanism excludes writers from a
worktree through its removal, so a write landing after the last content check
would be deleted even though the proof promises to keep a changed file, and
further stat passes only move that window. A covered file can equally appear
after it, at a path absent when every check ran, so no inspection can clear a
worktree the declaration covers. Every such worktree is therefore kept, and
its receipt names each file with the check's outcome, or the declared paths
when none was present. Every refreshed ignored listing is reconciled with the
evidence the checks produced: a covered file a later listing names, which no
check judged because it appeared after the first listing, keeps the worktree
instead of being accounted for by a broader rule. Collection authority for
verified content arrives with a mechanism that excludes writers through
removal; until then the declaration protects those paths, and collection
revalidation remains the enforcement point.

### Test scratch

`--kind scratch` selects a kind; it does not grant access to the system's
temporary directory. Declare the directory-name prefix in the repository's
`gc.scratch_prefixes`, include `scratch` in `gc.kinds`, and install or refresh
the collector so its confirmed bounds include that prefix. For Jig's test
scopes on a host whose system temporary directory is `/tmp`, the prefix is
`/tmp/jig-test-tmp.`. Other hosts use their actual temporary directory.
Report the declaration before enabling collection:

```sh
jig gc --repo <repository> --kind scratch --json
```

Jig's test preload records scopes and child launches outside the disposable
scope. Those records survive a killed test runner and can identify a scope
that a surviving child recreated without its original owner file. The
collector still inspects only roots within the declared prefixes.

A participating Bun child records its own identity and further launches
before running fixture code. Participation requires the current Bun
executable, `--no-env-file` and an explicit empty `--config`. The launcher
pins a private configuration snapshot before execution. This path supports
direct file or evaluation programs without additional application arguments.
Unsupported startup
options, nested test runners, shell commands and workers leave unresolved
records. A dead parent or a sampled process table never clears that
uncertainty. The collector reports that reason and keeps the scope. Legacy
scopes and other scratch remain report-only.

Collection requires a complete registration, verified process identities,
and the configured idle guard. Process cleanup and directory removal are
separate receipt entries. Once the registered runner has exited, collection
can reap its registered children. The directory stays until another proof
confirms every holder gone. The collector checks again under exclusive
scratch admission before each action. It does not use age as ownership
evidence. The test preload gives its sweep a short proof budget under the
same scratch admission. It detaches abandoned scratch only when every owner
record in the tree is a regular file whose PID and process start identity match
a durable registration at that same path, and the closed fixture membership of
the tree and of every registration inside it proves every holder gone. Before
moving a tree into a detached staging directory beside the test scopes, it
records that staging path and its own process identity under
`<store>.detached`, then releases admission before recursively removing the
detached tree and clearing the record. If startup is killed before removal
finishes, the killed run's own scope stays clean and a later startup sweep
recovers the detached staging directory once its recorded sweeper has exited.

A test process that ends normally removes its scratch and then retires the
registration it made, by the retirement rule below with itself counted as
ended. What stays is what that rule keeps: a run that was killed, a child that
still runs, a launch without its child's acknowledgement, a root that still
exists, or native launches inside another scope or registered root. A run that
cannot have the lock within a few seconds also leaves its registration. Later
runs and collection retire those.

The fixture registry caps new registrations at the [host's configured
limit](../../../../plugin/CONFIGURATION.md#the-machines-collection-policy). At
the limit, a writer checks a bounded set of existing registrations and retires
the ones it can prove dead. In a store of more than 2,000 it leaves those with
native launches to collection, because proving them reads the whole store while
every other test process waits. If that check cannot make room, the writer
returns a fixture registration failure with the limit. A store already over the
limit must come back within it before it admits new top-level registrations.
Jig's test runner prints one line with the count, the limit and the command to
run, and uses report-only mode for a fresh scope when there is no slot, when
another process holds the lock past the wait, or when a confirmed dead
collector still owns the scratch writer record. An inherited scope uses its
existing registration.

A run inside another scope does not go on in report-only mode when a
collection holds the lock past the wait of about six seconds: it fails with
`collection in progress`, `retry creation`. Such a run is a child that
inherits a run's registration, or a scope made under another scope's root. It
needs the lock to acknowledge its launch, to write its owner record and to add
its root to the registration it joins, and a collection that holds the lock
may be proving that enclosing tree abandoned and moving it. Only the admission
puts the new scope's records before that proof, so such a run refuses rather
than risk its scratch. A full registry does not stop it, because it takes no
new slot. Run it again once the collection has ended.

The collector reads up to 100,000 registration folders a page, the default
limit, with a two-minute read budget, so one run covers a full store. It builds
a name index from the existing directory and records where a collecting run
stopped. The next run starts from there without listing the earlier pages
again. A report leaves this position unchanged. An unreadable registration gets
an `unverified` receipt line. Removing a root that still exists requires a
complete read of the registry within the scratch proof's scan budget. An opaque
launch can still require an enclosure check across the store to decide whether
it can be retired. That check reads the store once, before the first lock, and
afterwards reads only the folders that changed.

A registration whose every root is gone has nothing left to remove, so it is
retired on lighter evidence than a root: every registered process has exited
and no launch still waits for its child's acknowledgement. An opaque launch
does not keep it, unless a scratch scope that still exists encloses its root,
whose own proof still counts that launch. Retirement runs under the same
exclusive scratch admission, at most 500 registrations per receipt line,
and the line names each registration it retired.

Every removal of a registration, whether the retirement batch or the scratch
kind retiring a registration's last scope, first renames the folder out of
the store into `<store>.retired` under a unique name, and only then deletes
its contents. The rename is atomic: a collector killed at any later point
leaves a remainder outside the store, which no longer counts against the
limit, and the next run lists up to 500 remainders, each as its own line, and
deletes them.
Retiring a scope that shares its registration with other scopes removes only
that scope's file. A registration inside the store whose membership cannot be
read is still kept and reported as unverified.

A scheduled run exits nonzero when the store remains at or over its limit and
the run retires no registrations, and the failure is the scratch kind's alone:
the receipt marks `scratch` as `failed` in its kinds, with the reason, and the
run's failure and exit name it. Every other kind runs in both modes, worktrees
first, and collects only on a collecting run. A run whose selection does not
include scratch (`--kind worktrees`) never reads the registry.

### Worktrees an agent tool makes

Claude Code's agent tool gives each isolated subagent a worktree of its own
under the clone's primary checkout, in `.claude/worktrees/`. No declared root
holds that directory and no runtime keeps a record of the trees in it, so
without this rule they pile up, and one still on a pull request's branch
holds that branch: no other worktree can check it out, and a workspace
manager makes a `<branch>-2` workspace instead. The kind derives the
directory from the clone's primary checkout, whatever roots the repository
declares, and marks each tree in it `runtime: agent-tool`.

The agent tool holds no session admission and keeps no registry, and a
subagent at work rarely shows as a process inside its tree (the session
running it has its working directory elsewhere), so what admits these trees
is the idle guard and the absence of a process holding the tree. The guard
uses the latest modification time in the tree and the verified modification
time of its `HEAD` reflog (Git's record of moves of `HEAD`), rather than a
committer-controlled timestamp embedded in an entry. Rewriting the reflog
during clone maintenance therefore restarts the guard conservatively. If the
reflog has no entries, the guard still counts the log file's own write
time beside the tree's modification times, and the receipt says so. What makes removal safe is the rest of
the proof, which applies unchanged: a tree is
collected only when it is clean (no changes, hidden index flags, operation in
progress or ignored content no rule accounts for), no open pull request
holds its branch or commit, and its commits are on a remote branch or under
a merged pull request's head. A clean tree that has no pull request and no
commit the base lacks is collected too, where a tree of another opener is a
finding. Collection runs the base branch's remove hook inside the tree and
parks its reflection findings, as for an Orca checkout. Right before removal
it checks again that the tree's commit and branch are the ones the final
proof saw, that it gained no changes, hidden index flags or operation, and
that no process holds it: the hook may run for minutes, and a commit on a
detached head would be on no ref once the tree is gone. Git has no
check-and-remove in one step, so gc takes the tree's `HEAD.lock` in its git
directory after the last scans and before that comparison, and holds it
until the removal. From then on a commit, checkout, switch or reset in the
tree fails with git's own "cannot lock ref" error instead of moving the
head, so no commit can land on a detached head between the comparison and
the removal, and none is lost. A `HEAD.lock` another git process already
holds keeps the tree, before its hook runs. When the removal does not happen, gc deletes its lock,
and the receipt says when it could not; a run stopped by a signal before
then can leave the lock behind. The file names `jig gc` and its process, so
a person can tell it from git's own, and the next collection takes over a
lock whose run has ended. A repository that keeps
its refs in [reftable](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md), git's newer reference storage, has no
`HEAD.lock` to hold: there gc keeps the tree, on a branch or detached, before
running its hook, since a tree on a branch can be detached and committed on
after the last comparison. Then it removes the tree with `git worktree remove`
without `--force`, which deletes ignored content such as dependency
directories, under a deadline of its own; a
removal cut short leaves the tree partly deleted, and the receipt says so.

A tree the kind keeps (an open pull request, unpushed commits, changes, a
process in it) is never changed. When it is on a branch, the reason names
the branch and the command that releases it while keeping every file and
commit: `git -C <tree> switch --detach`.

### Worktrees the process runtime makes

This line opens no such worktree: the process opener ships with the
dispatcher, in the release on `main`. The collector still recognizes the
worktrees it left, through the owner record that
`shared/process-worktree-owner.ts` reads. The opener creates plain git
worktrees under `$JIG_HOME/worktrees/<repository>/`, where
`JIG_HOME` defaults to `~/.jig` and the repository directory name includes a
digest of the clone's absolute path. Git's primary checkout is never removed.

From before creation or reattachment until the launch record names the
checkout, the opener holds shared `worktrees` admission. Before its create
hook runs it writes `jig-process-owner.json` in the worktree's Git directory:
the repository, branch, launch ids, the launches whose process is not yet
recorded, and recorded process identities. A caller
publishes its launch's checkout before the opener releases admission.

The collector includes the runs root even when the host uses another runtime.
A process owner is collectible only when every process identity its owner
record lists is dead; gc reads no dispatcher state. An owner record written within
the last day that still lists a launch as pending is a start that has not
recorded its process yet (a reattachment keeps earlier launches' identities
beside the new launch) and keeps the checkout; a launch leaves the pending
list when its process identity is recorded, so a finished run does not. Missing or malformed records keep the checkout. Orca lists every Git worktree of a repository whose
external worktrees it shows, so a process-owned checkout is often listed by
Orca too. It is then collectible only when both runtimes' evidence says it is
finished: the process owner's (above) and Orca's registry, which must show no
agent at work and no live terminal in it. Neither runtime's evidence stands
in for the other's. A registry that cannot be read, or that counts a terminal
whose agents it cannot report, keeps the checkout as unverified and the reason
names Orca. Git, pull request, ignored-content, process-holder
and idleness checks still apply. A checkout without a pull request may be
collected only when its commits are already on the base branch.

Collection holds exclusive admission through its final proof, the base
branch's remove hook, reflection parking and `git worktree remove`. After
the hook and immediately before removal it reads the owner,
processes and checkout identity again. An owner published before collection
therefore keeps the tree; no opener can enter during collection.

### Detached worktrees

A worktree on a branch is judged by the pull requests the forge lists for
that branch. A worktree whose HEAD is detached has no branch, so gc finds
its pull requests another way, and the reason it reports says which pull
requests and how they were found:

- **The drive's tree record.** When drive-pr's attach checks a pull
  request's head out detached, it records the pull request in the tree's
  git directory (`shared/driven-tree.ts`). While the head still descends
  from the commit attached and holds no other branch's work, gc judges the
  tree by that pull request.
- **The forge's pull requests for the commit.** Otherwise (no record, or a
  record the head has moved on from) gc asks the forge for the pull requests
  whose commits include the HEAD commit (`gh api
repos/<owner>/<name>/commits/<commit>/pulls`, bounded like every other
  forge call). Every one counts, a fork's included: an open one keeps the
  tree, and a commit no remote branch holds is covered only when a merged
  one's head contains it. A record left behind never names the pull request
  of work the head has moved on to. A commit the forge does not have, or
  one no pull request introduced (a direct push, a repository's first
  commit), is in no pull request; a listing that fills its page, any other refusal, or a
  record git cannot check against the head leaves the tree unverified.

The rest of the proof is the one a branched tree gets: a detached tree whose
commits no remote branch and no merged pull request's head holds is kept,
and one no pull request holds is judged as a tree without a pull request,
so one with commits of its own is kept. A tree detached at a commit of the
base branch is judged by the pull request the forge lists as bringing that
commit in, whose commits a remote branch keeps; where the forge lists none,
it is judged as a tree without a pull request.

### Run tabs

A run Jig starts in an Orca terminal tab records the tab under
`~/.local/state/jig/orca-tabs/` while it runs (`shared/orca-tabs.ts`), and
closes it when it ends: a run the dispatcher (`main`'s release) launched on
every exit, and a drive armed in a tab when it ends with nothing left for a
person. A dispatched run whose wrapper died has its tab closed by a later
dispatcher tick, while nothing runs in it. A run killed before
its end that nothing closed leaves the tab and its record behind, and a
tab a drive parked for a person stays until someone closes it, or until
its pull request merges: before the merge's follow-up starts, a
dispatcher tick (`main`'s release) closes, while it is idle, each run tab
recorded for the pull request or its item in the workspace joined to it
([how the dispatcher reads a workspace](https://github.com/jig-harness/jig/blob/main/design/dark-factory-dispatch.md#the-records-it-reads)). The
`orca-terminals` kind joins those records to `orca terminal list --json`,
read with the machine entry's `orca.command`, and proves each tab:

- **kept** while its shell is gone or its PID was reused (the record no
  longer proves the tab is the run's), while the shell has any child process
  (a command someone typed into it), or while its last output in Orca's
  listing, or its opening when Orca has no output time, falls inside the
  guard: `orca.terminal_idle_hours`, 24 hours by default, which the machine
  can lengthen and never shorten. A process table that cannot be read leaves
  every tab unverified.
- **closed** once it is idle past the guard. Collection reads Orca's listing
  and the process table again, then closes the recorded terminal with
  `orca terminal close --terminal <handle>`, never the whole tab, so a pane a
  person added beside it stays. Orca refusing the close is recorded as live.
- **forgotten** when Orca's listing no longer names it: only the record is
  deleted, and Orca is not called. A listing that leaves out a host or is cut
  short proves nothing about a tab it does not name, which stays
  `unverified`.

A tab whose shell is gone keeps its record until Orca stops listing the
tab; closing the tab by hand lets the next run delete the record. A report
(`jig gc --kind orca-terminals`) lists every recorded tab with its proof and
closes nothing. The records are read from the machine's Jig state, never
from a directory the environment names, so a tab Jig did not record is never
touched. With no records, Orca is not called.

### Worktrees Orca manages

Removing a worktree Orca manages with plain git leaves Orca's card, its
terminals and its agent records behind. When the machine entry names Orca's
command (`orca.command` in the user file's `gc` section, an absolute path:
the scheduled run is not inside an Orca terminal, so the command cannot come
from Orca's environment, and no environment names it), the inventory reads
`orca worktree list --json` for the repository and marks each checkout
`runtime: orca` or `runtime: none`. A list Orca cannot give in full fails the
inventory, so a checkout it manages never passes for a plain one.

An Orca checkout's proof reads Orca's registry (`orca worktree ps --json`)
before anything else, and again in the final proof before removal: an agent
Orca reports in any state but done (working, or waiting on a person) keeps
the worktree whatever git says, and a registry that cannot be read, is cut
short or does not list the worktree refuses collection. The registry stands
in for the session admission the opener does not hold, so an Orca checkout
that passes every other check is collected rather than reported. Collection
runs the repository's remove hook (`.config/worktree-hooks/remove`) inside
the worktree, parks its unsent reflection findings, and only then removes it
with `orca worktree rm`, never `git worktree remove`; when a step fails the
worktree stays and the receipt records the failure. The receipt of a
collected worktree names the hook it ran, or that the repository has none,
and the park.

The retiring branch could supply the hook, and it runs unattended with the
user's credentials, so collection extracts the hooks directory of the declared
base-branch commit and runs that copy, with the checkout as its working
directory; what the branch changed or added there is never run. A repository
whose base branch and checkout have no remove hook has nothing to run; a
checkout that brings a hook the base branch lacks keeps the worktree, as does
a hooks directory that `git archive` would alter through export attributes,
and so does one whose `bunfig.toml` differs from the base branch's, since that file could preload
code into the hook's Bun. A helper the hook starts from elsewhere in the
checkout is the branch's own; keep helpers beside the hook. The registry is read once more after the
hook and the park, right before `orca worktree rm`, because the hook may run
for minutes; an agent Orca started meanwhile keeps the worktree. A registry
that lists the worktree twice refuses collection. The hook's supervisor starts without the session's `JIG__` and
`JIG_OVERLAY` overrides, and its Bun ignores the checkout's environment files
and `bunfig.toml`. Parking refuses while any of those overrides is set, since
one may have moved the journal the findings were written to.

A process already in the checkout, in one of its terminals or left behind
by the hook, can still commit after the proof, and a commit on a detached
head is on no ref once the worktree goes. So collection holds an Orca
checkout to the commit and branch its final proof saw, as it holds
[a worktree an agent tool makes](#worktrees-an-agent-tool-makes): after the
registry, the launch markers and the process holders are read, it checks
that the checkout gained no changes, hidden index flags or operation, takes
its `HEAD.lock` and compares its commit and branch with the proof's. It
keeps the lock through `orca worktree rm`, which never moves the head
itself: Orca reads the checkout's status, stops its terminals and removes
it with `git worktree remove`, which deletes the lock with the worktree's
git directory; a branch it deletes afterwards is a ref of the repository,
not the worktree's head. For an Orca checkout, then, gc guarantees that a
commit made after the final proof keeps the worktree, the commit with it,
and that a commit, checkout, switch or reset tried between the last
comparison and the removal fails with git's own "cannot lock ref" error, so
none is lost. gc deletes its lock once Orca's answer settles the removal:
the worktree removed, or Orca's refusal, after which the receipt says when
the lock could not be deleted. While the answer leaves it unknown whether
the worktree is going (the cases below in which the launch guard claim
stays, among them Orca saying it is still deleting the checkout in the
background), gc leaves the lock in place, since Orca may still be removing
the worktree, and the receipt names it. The next collection of a worktree
that survived takes that lock over, since its contents name a gc run that
has ended, and holds it through its own call to Orca: the head stays held
from the first run's comparison on. Until then no commit can be made in the
worktree; when its proof finds it in use again, a person deletes the lock
by hand while no git command and no `jig gc` runs. Any other `HEAD.lock` (a git process's,
a running gc's, or one whose writer cannot be judged) keeps the worktree
before its hook runs, and so does a repository on
[reftable](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md), as for
an agent tool's worktree.

Orca offers no reservation that stops a start between the registry's last
read and the removal. Jig's plugin for Orca closes that gap from inside Orca: its
`agent.launch.before` hook refuses a launch into a worktree gc holds, and
leaves a marker for every launch it lets through. gc and the plugin share
that through the [launch guard record](#the-launch-guard-record). For each
Orca checkout it collects, gc:

1. writes its admission for the worktree;
2. re-reads Orca's registry, after the hook and the park as above;
3. keeps the worktree when a launch marker for it is within the settling
   window or not older than the admission, or when the registry shows an
   agent in any state but done;
4. otherwise marks its admission submitted and removes it through Orca;
5. deletes its admission, unless `orca worktree rm` was called and gave no
   answer.

Only the removal call's answer, success or Orca's explicit refusal, the
worktree's absence from the disk and from Orca's list of the repository the
admission names, or another worktree made at its path since releases a
submitted admission. A call that timed out, exited nonzero without a refusal, printed
output gc cannot read, or answered that Orca is still deleting the checkout
in the background (it stopped waiting, or answered on accepting the
removal) may or may not have removed the worktree, so
the admission stays and the plugin's hook keeps refusing launches into it; a
gc that crashed after the mark leaves it the same way. The receipt line says
so (`details.claim: kept`, and the reason says why). The next collection
of the worktree takes the admission over from the collector that ended,
keeping its mark, proves the worktree idle again and calls `orca worktree rm`
once more; that call's answer releases it, and a refusal before the call
keeps it. A worktree whose proof finds it in use again is not collected, and
the admission stays until a person removes it after inspection; its receipt
line names the claim (`details.claim: standing`, with `details.claimNote`
saying how to inspect it) and the printed report repeats the note. A worktree that is gone from the disk and from Orca's list is
never collected again, so each run of the worktrees kind also lists, as a
line of its own with `details.claim: gone`, every admission a collector of
that repository that ended left on a path under the declared roots that is
gone from both, and collecting that line deletes the admission. Only the
repository an admission names settles it from Orca's list: two repositories
may declare a common worktree root, and one's list cannot hold the other's
worktree. While Orca's list cannot be read the admission stays. An admission
another repository's collection wrote, or one written before admissions
named their repository (version 1), is listed the same way but never
collected: its line is unverified and says why, and the admission stays
until a run of its own repository settles it or a person removes it after
inspection. A worktree made again at a claimed path is another incarnation
of it, which does not inherit the claim: each run also lists, as a line of
its own with `details.claim: superseded` whose resource is the admission's
file, every admission a collector that ended left on a path under the
declared roots where a worktree born later than the one it claimed now
stands, and collecting that line deletes the admission after reading the
incarnation once more. The disk is that proof, so any repository whose
roots hold the path settles it. A live collector's admission is never
touched.

The launch markers are read once right after the admission, before the hook
runs, and again after the registry's last read. A worktree the guard keeps is
`refused`, and the reason names the launch. gc trusts the guard only while
the plugin's heartbeat is fresh. Without one (the plugin is not installed,
Orca is closed, or its worker stopped) collection runs as it would without
the plugin. Every Orca checkout's receipt line says which held when it was
proved and collected: `details.guard` is `guarded` or `unguarded`, the
reason ends with why, and the report prints it beside the runtime, as in
`(orca, unguarded)`. Each collection of an Orca checkout first deletes the
launch markers older than a day.

#### The launch guard record

The plugin's hook must answer within two seconds without awaiting a call to
Orca, and the plugin is plain Node with no dependencies, so it reads and
writes these files directly. This section is the contract between the two;
`shared/orca-guard.ts` is gc's side of it.

**Directory.** `<home>/.local/state/jig/orca-guard/`, the same Jig state root
every other machine record uses. Orca's plugin worker receives `PATH`,
`HOME`, the locale, `TZ` and the temporary-directory variables, and no
`XDG_*` or `JIG_*` variable, so the default depends on the home directory
alone:

| Platform | Directory                                                    | How a plugin computes it                                                                                                                                                                                                                       |
| -------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux    | `$HOME/.local/state/jig/orca-guard/`                         | `path.join(os.homedir(), ".local", "state", "jig", "orca-guard")`; `os.homedir()` is `$HOME`                                                                                                                                                   |
| macOS    | `$HOME/.local/state/jig/orca-guard/` (not under `~/Library`) | the same; `os.homedir()` is `$HOME`                                                                                                                                                                                                            |
| Windows  | `%USERPROFILE%\.local\state\jig\orca-guard\`                 | the same; Node's `os.homedir()` reads `USERPROFILE` and, in a worker without it, asks Windows for the profile directory. Do not use `HOME`: a Unix-style shell on Windows may set it to another directory, and Jig does not read it on Windows |

Jig honours no `XDG_STATE_HOME` here, so neither may the plugin. A plugin
setting that overrides the directory must name the one Jig uses.

**Files.** One file per entry. A writer writes the whole JSON to a temporary
file in the same directory, named so it does not end in `.json` (Jig's start
with `.` and end in `.tmp`), then renames it into place; nobody edits a file
in place or reads, changes and rewrites a shared one. gc publishes an
admission with a link instead of a rename, so a second collector's link fails
rather than replacing it. It takes over an admission whose holder is dead,
or deletes one whose worktree is gone, only while it holds a file lock
beside it (`admissions/reclaim.<digest>.lock`, the lock `shared/file-lock.ts`
publishes whole and hands from a dead holder to one reclaimer at a time), after
reading the admission again, and takes it over by a rename, so the file is
never absent meanwhile. It marks its own admission submitted by renaming the
marked copy over it.

| File                    | Written by                                                             | Kind                   |
| ----------------------- | ---------------------------------------------------------------------- | ---------------------- |
| `admissions/<key>.json` | gc, while it collects the worktree                                     | `orca-guard-admission` |
| `launches/<key>.json`   | the plugin, for each launch it lets through, before the launch goes on | `orca-guard-launch`    |
| `heartbeat.json`        | the plugin, about every 60 s while its worker runs                     | `orca-guard-heartbeat` |

**Key.** `<key>` is the lowercase hexadecimal SHA-256 of the worktree's path,
as UTF-8 bytes, exactly as Orca reports it (its `path` in
`orca worktree list --json`): no resolved links, no changed separators, no
trailing slash added or removed.
In Node, `crypto.createHash("sha256").update(path).digest("hex")`.

**Format.** Each file is one JSON object carrying the
[record envelope](../../../../plugin/RECORDS.md#the-registry-and-the-envelope): `kind`, `v`
(the schema version: `2` for an admission, `1` for a launch marker and the
heartbeat), `key`, `writer` (an object with at
least `host`, a non-empty string, and optionally `pid`, `bootId`, `start` and
`login`) and `at` (a UTC time as `Date.prototype.toISOString` writes
it), then the kind's own fields. A writer may add no other envelope field
(`generation` is unused here). gc writes the JSON on one line followed by a
newline, with every `<` and `>` inside a string escaped as `\u003c` and
`\u003e`; a plugin may write any valid JSON, and `JSON.parse` reads both.

An admission. Its `at` is when gc wrote it, `repository` the path, links
resolved, of the repository whose collection wrote it, `incarnation` what
stood at the worktree's path when gc wrote it (its inode and its birth time
in nanoseconds, joined by `:`; absent when gc could not read it), `holder`
the collecting process's identity (`shared/liveness.ts`), and `submitted`,
present once gc is about to call `orca worktree rm` under it, when it did so,
in the same form as `at`. Orca can give a worktree made again at a path the
id the old one had, so the id cannot tell the two apart. gc takes the
worktree at the path as made again only when its birth time is later than
the one `incarnation` records: an inode number can change on a remount and
a birth time can be set back, so neither a changed inode nor an earlier
birth time counts, and without both birth times nothing does. Version 1,
which earlier releases wrote, has no `repository` and no `incarnation`; gc
still reads it.

```json
{
  "kind": "orca-guard-admission",
  "v": 2,
  "key": "481ad110b5d9b30b0c46972739bb0e3d2aeb2c05c5dd3804e8a124048162f2ca",
  "writer": {
    "host": "laptop",
    "bootId": "6c2e8f4a-1b3d-4f5e-9a7c-2d4b6e8f0a1c",
    "pid": 48213,
    "start": "Thu Nov  5 03:00:01 2026"
  },
  "at": "2026-11-05T03:00:12.345Z",
  "path": "/home/ada/orca/workspaces/app/topic",
  "repository": "/home/ada/dev/app",
  "incarnation": "40894477:1793847601123456789",
  "holder": {
    "hostId": "3f1c9a0e5b7d4e2a8c6f1b0d9e7a5c3b",
    "host": "laptop",
    "bootId": "6c2e8f4a-1b3d-4f5e-9a7c-2d4b6e8f0a1c",
    "pid": 48213,
    "start": "Thu Nov  5 03:00:01 2026"
  },
  "submitted": "2026-11-05T03:04:40.118Z"
}
```

A launch marker. Its `at` is when the plugin let the launch through,
`workspaceId` is Orca's id of the workspace, and `agent` the agent it
launches:

```json
{
  "kind": "orca-guard-launch",
  "v": 1,
  "key": "481ad110b5d9b30b0c46972739bb0e3d2aeb2c05c5dd3804e8a124048162f2ca",
  "writer": { "host": "laptop", "pid": 51022 },
  "at": "2026-11-05T03:00:13.002Z",
  "path": "/home/ada/orca/workspaces/app/topic",
  "workspaceId": "repo-1::/home/ada/orca/workspaces/app/topic",
  "agent": "claude"
}
```

The heartbeat. Its `key` is always `heartbeat`, `pid` is the worker's
process id and `pluginVersion` the plugin's version:

```json
{
  "kind": "orca-guard-heartbeat",
  "v": 1,
  "key": "heartbeat",
  "writer": { "host": "laptop", "pid": 51022 },
  "at": "2026-11-05T03:00:00.000Z",
  "pid": 51022,
  "pluginVersion": "0.4.0"
}
```

**Order.** The hook writes its launch marker first, then reads the
admission: when an admission stands, it refuses the launch. gc writes its
admission first, then reads the launch marker. Each side writes before it
reads, so a launch and a collection that overlap are seen by at least one of
them. A refused launch's marker keeps the worktree for this collection,
which costs a later run and loses nothing.

**Reading.** A heartbeat that is missing, does not parse, lacks its `pid` or
`pluginVersion`, or has a `kind`, `v` or envelope a reader does not know
counts as absent. An admission or a
launch marker in that state (a launch marker also when its `path`,
`workspaceId` or `agent` is missing) counts as present: the plugin refuses the launch,
and gc keeps the worktree and leaves the file for a person to inspect. So
does an admission whose `submitted` is present but not a time, and a version
2 admission without its `repository` or whose `incarnation` is present but
not a non-empty string. A reader
ignores a kind's field it does not know, so a field added to a kind keeps
its version: the plugin's hook, which refuses a launch into any worktree
with an admission present, reads an admission with `submitted` as it reads
one without. The admission's `repository` and `incarnation` changed its
version instead, because a reader that ignored them would release a claim
from a list or a disk that cannot show its worktree gone: a release of gc
that reads only version 1 keeps a version 2 admission as one it cannot read,
for a person to inspect, and never releases it. A submitted admission
excludes launches whatever its holder's state: a reader that ever treats a
dead holder's admission as abandoned may do so only for one without
`submitted`, except that gc releases one whose worktree a later one has
superseded at its path, since what it claimed is then gone.

**Constants.**

| Constant            | Value | Meaning                                                                                                                                                                                             |
| ------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Heartbeat freshness | 180 s | The heartbeat is fresh while its `at` is within 180 s of now; gc collects as guarded only then                                                                                                      |
| Settling window     | 120 s | A launch marker keeps its worktree while its `at` is within 120 s of now, and always when its `at` is not before the admission's `at`                                                               |
| Marker retention    | 1 day | Each collection of an Orca checkout first deletes launch markers whose `at` (or, when one does not read, whose modification time) is more than a day old, and the plugin's temporary files that old |

An admission is deleted by the collector that wrote it once the worktree is
removed or kept, unless it is submitted and the removal call gave no answer.
One left by a collector that ended stays until a later collection settles
it, judging its holder dead by identity, never by age: the next collection
of that worktree takes it over (dropping its `submitted` when it was written
for another incarnation, whose removal is then settled), or a run of the
repository it names finds the worktree gone from Orca's list and from the
disk and deletes it, or a run of any repository whose roots cover the path
finds a worktree made again there, born later, and deletes it. Until then the hook refuses launches
into that worktree.

Reports and collections use the same receipt schema and human formatter.
`would-collect`, `collected`, `refused`, `finding`, `unverified`, `gone` and
`failed` are distinct outcomes. `gone` is a scratch root or worktree deleted
after the inventory listed it: nothing is left to collect, and the exit status
does not change. An entry deleted while its root is walked is skipped and
counts as activity now, so the idle guard keeps the root; any other read error
still leaves the resource `unverified`. A worktree's proof that throws is
`gone` only for a missing-path error once the worktree is deleted; any other
error it throws still fails the run.

Exit status is 0 for a completed run, including no eligible resources, 1 for an inventory or collection failure, and 2 for bad
arguments or configuration. Receipts live under
`~/.local/state/jig/gc/<date>/<run-id>.json`; the run id includes start time,
process id and a random identifier so concurrent runs cannot overwrite one
another. Unfinished receipts preserve their action evidence even past the
retention period. A missing process identity or forge answer keeps the resource. An interrupted
run retains `completed: false`; a resource whose removal started retains its
proof with an unverified completion until the result is recorded.

A run whose configuration fails before it plans any kind (a report,
`--collect` or `--scheduled`) collects nothing, prints the reason on standard
error and still writes a receipt, with no kinds or resources and a `failure`
naming why: `code` is `configuration` for a gc setting the run refuses (exit 2) and `unreadable` for a configuration file it cannot read (exit 1), and
`reason` is the message printed. Nothing was left in flight, so the receipt
records `completed: true` and expires with the rest. A receipt without
`failure` planned its kinds.

The installed job reports daily and collects on the configured weekday
(Sunday by default), or on any day when free space on the home filesystem
falls below `gc.min_free_bytes` (400 GiB by default). Set the threshold to
`0` for weekday-only collection. The same schedule applies to worktrees
with merged or closed pull requests, and every collection still requires
the kind's removal proofs. The job uses launchd on
macOS, a systemd user timer on Linux where available, and cron otherwise.
The job records its environment, and runs `gc --scheduled` with the installed
harness program, whose path the install records. Installing a new harness
release moves the job to the new program, since the old release's folder is
pruned later, keeping the schedule and the environment; when a job cannot be
rewritten, the install says so on standard error and names the command that
writes it again, and does not fail. It also moves a job an earlier plugin wrote.
A job of another Jig home (`JIG_HOME`) is left alone. The job holds no
`BUN_*` or `NODE_OPTIONS` variable, which the harness refuses to start with. The job's environment carries
`CLAUDE_CONFIG_DIR` and `CODEX_HOME` when set, so the registry it asks is the
one the install used. A run is bounded: the scheduled run starts itself as a
supervised child, and past the heavy-run lock's wait (`LOCK_TIMEOUT`, an hour
unless set) and two hours more, or when the scheduler stops it, the child's
process group gets `SIGTERM`, then `SIGKILL` 30 seconds later, and the run
fails. The supervisor signals only the process groups it started: a
descendant that starts its own session leaves the group, is not stopped, and
can no longer hold the run open. Install records `LOCK_TIMEOUT` in the job when
it is set, and refuses a value the lock would not accept. A failed install puts
back the previous job's files and activation. Collecting
runs hold
the same heavy-run lock as local gates, exclusively: a collection waits until
no heavy run holds any of the lock's slots, holds them all while it
collects, and new heavy runs wait behind it. A heavy run that hangs therefore
holds back every new run on the machine until the collection's lock wait
(`LOCK_TIMEOUT`) runs out; set a shorter one for the job where that is too long. The design's later container, branch
and process kinds wait for the first-stage rollout to run in a working
repository. Registered test scopes have conditional collection; other scratch remains report-only.

This implements the resource lifecycle practice of
[M12](https://github.com/jig-harness/jig/blob/main/modules/M12-parallel-agent-ergonomics/README.md).
