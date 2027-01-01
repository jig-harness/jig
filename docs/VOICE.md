# Jig's voice

How to write Jig's visitor pages: who reads them, how the writing sounds,
what never appears on them, and passages rewritten to show the difference.
A page written to survive review reads like a reference. Every exception sits
inside its sentence, and every mechanism has its name. Roadmap numbers and
configuration keys sit in the story. A reader with ten minutes then leaves
without knowing what Jig does for a team.

## Where it applies

Visitor pages are the pages a reader meets first:
[README.md](../README.md), [FACTORY.md](../FACTORY.md),
[FEATURES.md](../FEATURES.md), [ROADMAP.md](../ROADMAP.md), and the copy
written into the site's own pages and components (`website/src/`). The banned
list below applies to them.

Reference pages keep their density: the modules, the skills, the glossary,
the configuration reference, the principles. They serve a reader who wants
the exact rule. The voice below is the aim there too, and the banned list
does not bind them.

The site renders the visitor documents. A fix goes into the document, never
into the site alone ([Which document wins](README.md#which-document-wins)).

## The readers

- **The evaluator.** An engineer or a lead who decides, in ten minutes,
  whether a team should use Jig. They know agents and pull requests, and none
  of Jig's words.
- **The adopter.** A maintainer who sets Jig up in a repository and wants
  the exact rule.
- **An agent.** A coding agent sent to the site. It reads the Markdown copy
  the site serves beside each page.
- **The head of information security (CISO).** They decide what an agent may
  reach. They ask what data leaves and who holds the credentials. A limit they
  have to act on, such as the operating system a part needs, stands inside the
  sentence it limits.

The Security page serves the head of information security. The other visitor
pages serve the evaluator. Reference pages serve the adopter and the agent.
The [site map](../design/website.md#the-site-map) names the reader and the
question of each part of the site.

## The voice

These passages set the voice. The maintainer may replace any of them with a
passage that sets it better, and the description below then follows the new
one.

> Some of Jig's parts are programs that run the same way every time. Others
> are an AI model reading instructions and deciding. A team that adopts Jig
> needs to know which is which.

The opening of the [mechanism map](../plugin/MECHANISMS.md). A fact, its
contrast, and why the reader cares, each in a short sentence.

> Nothing needs restarting after a night: the timer ran every tick.

The morning routine of [the dispatcher](../plugin/README.md#the-dispatcher).
The reader's worry comes first, then the mechanism that settles it.

> Two pull requests never edit the same lines, so merging one does not put
> the others in conflict.

The changelog feature of
[FEATURES.md](../FEATURES.md#change-notes-and-a-changelog-nobody-fights-over).
A boundary stated as an absolute, then the consequence a team feels.

What they share:

- A sentence says what happens, who does it, and what it leaves behind.
- The actor has a name: a person, an agent, a session, a skill, Jig.
- A boundary is short and absolute: "A person merges."
- A number that constrains stays. A number that counts the list beside it
  goes, or a check derives it.
- A workshop image appears once, to name a thing, and goes no further.
- The tense is the present.
- The home page and the adoption pages say "you". Every other page names a
  generic actor: a team, a maintainer, an agent. The
  [message texts](../design/website.md#the-message-the-delivery-line) and the
  hub's status keep their "you" on any page.
- No adjective sells.

## Names

A reader meets these names for Jig's parts
([ADR-0037](adr/ADR-0037-users-read-jig-the-hub-and-machine.md)):

- **Jig** is the product, its dashboard and its installed app.
- **the hub**, in lower case, is the server a team runs. Use it only where a
  page explains installing, operating or choosing how to run Jig (such as the
  ways to run it); day-to-day dashboard copy and notifications never name the hub
  and say "Jig" instead ("Can't reach Jig").
- **machine** is a computer where agents work.

Harness, dispatcher, runner, front, station, line and Relay are the words of
the code, the designs and the maintainers' documents. Existing visitor pages
still keep the factory story ("station", "line"), "harness", and `v0.442.6`'s
"dispatcher" until rewritten; new user-facing text avoids them. The page
name "The line" stays.

A page that says how Jig runs tells both ways
([ADR-0016 § v1.17](adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-22--two-steps-in-your-session-and-with-a-hub-v117)):
Jig in your session (outside managed scope), and Jig with a hub. Where the
hub runs and how it hears of a change for each source are settings of the
second way, never levels. A page that describes the hub carries the
[hub's status](../design/website.md#the-message-the-delivery-line).
A page that shows the stations of the line says what a station is at its
first use, or calls them steps.

## Banned on visitor pages

- A roadmap item number in a sentence. A feature's "On the roadmap" field
  and the roadmap page say what is open.
- A configuration key or a file path in the running text. Link the page that
  documents it.
- A term of art before its plain meaning. Say what the thing does, then give
  its name and link the glossary.
  This rule covers terms Jig coins, not terms a reader brings, such as “software factory”.
- "Software factory" in the site's headline or opening.
- A sentence over 30 words.
- Two semicolons in one sentence.
- A parenthesis that holds more than three items.
- "Today", "so far", "not yet" or "still" as a marker of time.
- "Leverage", "seamless", "robust", "powerful", "best-in-class", "simply",
  "at scale", "under the hood".
- A rhetorical question as a transition, or one the next sentence answers.
- An em dash, or an aside between dashes where a sentence of its own would do.
- The passive voice where the actor is known.

### Patterns that read as machine-written

A reader who meets one of these stops trusting the page. They bind headings,
captions, buttons and labels as much as running text.

- **A tally as rhetoric.** "One request", "Two steps", "Three things to
  know". Name the thing. A number stays where a reader needs it to act.
- **Clipped halves.** "Same rules. Every change." Write one sentence with a
  verb.
- **A slogan as a heading.** A heading says what the section holds.
- **"Not X but Y"** where nobody claimed X. Say Y.
- **Threes for the rhythm.** List what there is, whether that is two or five.
- **A closing line that sums up.** End on the last fact.
- **An invented story that the page hangs on.** A reader starts at the most
  prominent block, not at the paragraph that introduces the story. Explain
  the steps themselves, and link to a real case.
- **A block that needs the one before it.** Each block names its subject.

A test for a doubtful sentence: say it aloud to a colleague across the desk.
If nobody would say it, rewrite it.

## What the check counts

The [quality gates](../GLOSSARY.md) run
[`scripts/check-voice.ts`](../scripts/check-voice.ts) over the visitor
documents. It runs the `decide` skill's
[Simplified Technical English](../GLOSSARY.md)
[linter](../packages/harness/src/skills/decide/ste-lint/README.md), a program that
checks prose against that standard's rules, under this guide's caps. Each of
these is one finding:

- a sentence over 30 words
- a sentence with more than one semicolon
- a match of the linter's word rules: a phrasal verb, a marketing adjective
  it knows, an action frozen into a noun, a list item that ends on "and" or
  "or"

The check reports passive voice as advice and never counts it. The other
bans need a reader, so the writer and the reviewer hold them.

The check keeps no baseline file. The [ratchet](../GLOSSARY.md) in
`bun run quality` counts each document at the
[merge base](../GLOSSARY.md) and in the change, and refuses a change that
raises a document's count. A count may fall in any
change. A refusal names the document and quotes each new sentence.
`bun scripts/check-voice.ts --list FACTORY.md` lists every finding of one
document, with its sentence.

## Before and after

Each pair shows a passage that fails this guide, then the same facts written
for a visitor.

### A heading that counts

Before:

> **Two steps**

After:

> **How a team runs it**

The first heading counts the paragraphs below it. The second says what they
answer.

### A story the reader has to learn first

Before:

> An invented example, #42: a team wants to export its contacts. Each step
> leaves a record the next one reads.

The most prominent block under this text is a card labelled "#42 Export as
CSV". A reader looks at the card first, and it means nothing without the
paragraph above it. The second sentence describes the page's own idea and
tells the reader nothing about Jig.

After, one sentence at each step of the picture, such as:

> **Check:** Your team's tests and rules run on the new code. If something
> fails, the change goes to Repair.

Each sentence stands alone, and names who or what acts.

### A sentence that admires itself

Before:

> It starts work by itself and brings you the decisions that are yours.

After:

> It starts work by itself and asks you when a change needs a decision.

"The decisions that are yours" sounds considered and leaves the reader to
work out when they are asked.

### A bullet that carries every list

Before:

> - **Fitted to how the organization works.** Jig is modular, configurable
>   and extensible:
>   - modules adopt one at a time, and none requires another's strictest level;
>   - an organization's own values (its gate command, reviewers, tracker team
>     and labels, pull-request policy, change-area catalog) live in
>     configuration, in layers for the person, the repository and the single
>     run, rather than in the skills' code, and the audit checks that
>     configuration against the repository; the values the skills still assume
>     (fixed tracker label groups in the review skill's deferral step, a remote
>     named `origin`) are listed in ROADMAP.md item 10;
>   - …

The second item is one sentence with two semicolons and a parenthesis of
more than three items. It cites a roadmap number, marks time with "still", and names the
change-area catalog with no plain meaning.

After:

> **Fitted to how the organization works.** A team adopts one module at a
> time, and no module needs another at its strictest level. The
> organization's own values come from configuration: the command that
> runs its checks, its reviewers, its issue tracker's team and labels. The
> skills read that file when they run, and the audit checks it against the
> repository.

What the skills assume moves to the roadmap page, with the other open work.

### A feature that names every mechanism

Before:

> `file-issue` puts the work item on the issue tracker first: a body that
> still holds once the code moves, labels from the repository's label
> taxonomy that are checked before anything is written, and a search for a
> duplicate. `do-item` picks up one work item from the issue tracker,
> implements it, opens a pull request the way the repository's pull-request
> policy says, and starts `drive-pr`, which runs the review rounds unattended
> until the pull request reaches one named end state (converged, waiting on a
> person, conflicting, …).

The paragraph opens on a skill's name before the reader knows what a skill
is. Its second sentence chains every step and ends on a parenthesis. "Label
taxonomy" and "pull-request policy" arrive with no plain meaning.

After:

> An agent takes one work item from the issue tracker, builds it and opens a
> pull request. The review then runs with nobody watching. Each round is a
> fresh agent, which gives every open review thread an outcome: a fix, or a
> reply that says why not. The rounds stop when the pull request is ready or
> needs a person. A person merges.

The skills' names move to the feature's "Skills" field.

### A headline that opens on a term of art

Before:

> Scaffolding that lets AI agents work your repository well — adopted one
> module at a time.

The first word is Jig's own term, the reader learns nothing about what Jig
is, and "well" promises nothing a reader can check.

After:

> Jig is a system for running many coding agents on a team's repositories.
> They build, check and repair several changes at the same time. A person
> answers their questions and decides when to merge.

The first sentence says what kind of thing Jig is, in words the reader
already has. The second says what the agents do, and the third where a person
takes over. The README says next what a reader can install, and gives the term
of art, a [harness](../GLOSSARY.md), after that.
