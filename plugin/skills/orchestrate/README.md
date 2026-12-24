# From a broad topic to started work

When several linked ideas have no single work item yet, `/jig:orchestrate`
keeps one session with the person while fresh sessions gather evidence,
record decisions and file work. Without it, investigation fills the
discussion's context and the session can end in advice with nothing started.

The session splits the topic into tracks, surveys them in parallel, brings
back decisions with recommendations, and records the person's answers.
Verified defects are filed separately. Work spanning several pull requests
gets a plan for review; after approval the first wave becomes issues and
starts the way the session finds and tells you. When the repository's Hub
names it, you start the issues with the Hub's Dispatch or its pickup label.
Otherwise, with a configured dispatch identity, the tracker script queues
the approved keys for it or a served person. With neither, or when it cannot
tell, the session files the work and asks you how to start it. A separate plan
keeper keeps the plan, and the topic's notebook keeps what was agreed and
what is still owed.

The notebook is a folder on your machine, `~/.jig/orchestrate/<topic>/`
(under `JIG_HOME` when that is set), outside every repository and never
committed. Claude Code and Codex read it alike. It holds:

- `state.md`, the topic as it stands now, rewritten whole at every change:
  the focus, the decisions waiting on you with a recommendation each, what
  the session owes and by when, what is running, cautions, the next act,
  and links to the issues, plans and pull requests involved.
- `journal/`, a folder with one file a day, `<date>.md`, only ever added to: each decision,
  ruling and action with its reason, for when someone needs the history.

Reports and notebook entries link directly to issues and pull requests in
other repositories using full Markdown URL links.

While started work runs, each check on it does two more things. First,
some stops need nobody's judgment to clear: a drive that stopped on a
passing failure, a claim no session holds any more, a follow-up that failed
without asking anyone anything. If you give the session a standing grant for such
recoveries, it journals the pending attempt before an operator session
sends it and records the result when it comes back. An interrupted attempt
counts toward the retry limit until there is evidence that no send took
place. The session reports each send at your next return. Scope,
architecture, merges, changes of policy and questions the
repository reserves for a person stay yours, grant or not. Second, it
compares the sessions running with the slots the accounts offer. When far
fewer run than could while work is waiting, it finds out why (an item held
quietly, missing facts, a blocked wave, an empty queue) and tells you,
rather than leave the capacity idle until you ask.

A session started with `/jig:orchestrate <topic>` reads `state.md` first and
picks up from it alone. It rewrites the state and adds to the journal at
each natural pause. When the session has run long, it suggests at a quiet
moment that a fresh session take over: once you agree, it writes the state,
starts the successor with the same `/jig:orchestrate <topic>` (or gives you
the command to run), checks that the successor is running, and stops
acting.

Run `/jig:orchestrate <topic>`. It requires no configuration section of its
own. It uses the repository's existing plan review facility, with chat
review as the fallback, and keeps its record in the notebook, with a plain
file outside the repository as the fallback. If the runtime
cannot start fresh sessions, it provides briefs for separate sessions and
waits for their results. A person owns the decisions; unattended use stops
at a question. The coordinating session writes no repository files and
does no implementation or merge; the notebook is the one thing it writes.

For one work item use [do-item](../do-item/README.md), one technical dilemma
[decide](../decide/SKILL.md), a system explanation
[explain](../explain/SKILL.md). This skill prepares work for those skills;
it is separate from a host's general worker-agent orchestration facility.

The [agent procedure](SKILL.md) holds the steps and runtime fallbacks.
