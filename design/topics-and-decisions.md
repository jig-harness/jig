# Topics, decisions, tasks and the shelf: design

**What problem this solves.** Agents ask people for many decisions and hand
them small tasks. Those questions live in a notebook on one machine, in a chat
or on an issue. Nobody else sees them, nothing keeps them current, and a month
later nobody can say what a choice rested on. With this built, every question
has a number, a link, an owner and its evidence. A person answers it on a
phone, in the Hub or in chat. A colleague can read along, comment, answer what
is asked of them and take the work over.

This is an active design. The question-kind classifier and its four ordinary
kinds (`scope`, `next-item`, `design`, `naming`) are on `main` (#5666), and
schema 14's storage tables, readers and Hub-local random person numbers (#5702)
are in place. An agent's session keeps a topic and asks up to five questions with
`jig topic` and `jig decision ask` (#5712). A person answers on the
question's card in the Inbox, with one press (#5713). A session waits for
answers with `jig topic wait`, and the owner's next one takes the lead (#5714).
It hands a person a task with `jig task add`, which ends on their word (#5718).
The remaining work still needs the
[changes to earlier decisions](#what-this-changes-in-earlier-decisions) first.
It extends the [orchestration notebook](../GLOSSARY.md) and the
[notebooks planned for the Hub](post-hub-experience.md)
([#3845](https://github.com/jig-harness/jig/issues/3845)). The tables, queries
and migration are in [the schema chapter](topics-and-decisions-schema.md). It
is [item 66 of the plan](plan.md#66-topics-decisions-tasks-and-the-shelf-on-the-hub).

**Done when** one busy topic has run for two weeks without a hand-kept list, a
colleague has answered a question and taken a topic over, and people were asked
no more often than [before](#did-it-help).

One busy machine showed the size of the need:

| Measured | Result |
| --- | --- |
| Decisions numbered by hand in one topic, 12 days | about 500 |
| Of those, named with no issue and no pull request | about a third |
| Open at one time | 35 to 45, a quarter of them acts rather than questions |
| Topics on the machine | 55, none with an owner, a lock or a reader |
| Largest notebook state | 130,000 characters, two thirds of it waiting questions |
| Pages made for people to look at, 7 days | 312, from 149 sessions |
| Of those pages, removed after 30 days even when a decision rests on them | all |

## Decisions

The maintainer settled these on 2026-12-29.

| Choice | Decision | Alternative and cost |
| --- | --- | --- |
| Does an answer count that a person typed in an agent's chat? | Yes, for ordinary choices that can be undone, when the session belongs to the person asked or the owner, under the [rules for reported answers](#reported-answers). | Never. An agent then cannot misreport anything, but every answer given in a chat has to be given again in Jig. |
| May shelf pages run their own scripts? | Yes, [sealed off](#opening-a-page), for pages of one's own sessions. A page from somebody else shows its picture first and runs on request. | No. Serving is simpler, but 246 of those pages use scripts and would break. |
| Does the first release take answers for releases, payments and access rights? | No. It shows the question and says where to do it. Later the person's own signed-in click counts, where Jig can prove that no agent reaches that browser, and after that a passkey over the exact text. | Yes, from the start. That needs new classes and a proof that no agent can press the button. |
| Are pauses measured? | Off until the Hub's owner turns it on. No figure names a person. | Always on. More data, and it measures people who did not agree. |
| Are pauses split by kind of question? | Yes, and by the part of the pause, behind the same switch. | One total. It shows that people wait, not what to change. |
| Where is the shelf in the dashboard? | Its own page, since many items belong to no topic. | A switch inside Topics. One entry less in the menu. |
| Does Merge stay a page of its own? | No. It becomes a [tab of the Inbox](#in-the-dashboard), because a pull request that is ready is one more thing that waits for a person. | It stays. Each ready pull request then stands in two places, as today. |
| Which topics may an agent's token use? | Those it created and those the person named for it, when the person issued it in the dashboard with the [right to create topics](#who-may-see-what). | Every topic of that person. Nobody has to name one, but a single token then opens all their private topics. |
| Where is the history? | A link beside the Inbox's title, to a page with the same tabs and a search. | A tab. It crowds the bar on a phone and mixes a time with three kinds. |

## How it works

### Four things

- A **topic** is a line of work or thought that outlives one session. It has an
  owner, an audience, a brief, a timeline and at most one *leading session*, the
  agent session that asks and writes for it.
- A **decision** is a question with options, a recommendation, what it holds up
  and by when. People call it by a short number, such as D41.
- A **task** is an act only a person can do, with steps and a check. T12.
- A **shelf item** is a page, picture, PDF, video or folder made for people to
  look at. Each version is fixed and has its own link.

A decision or task cites exact versions of shelf items as its evidence. That
is why the shelf belongs here: people decide on what they saw.

| Exists today | With this design |
| --- | --- |
| [`parked-decision/v1`](../plugin/protocol/needs-and-answers.md#the-decision-record) | Reused whole as the wording of a decision. Evidence and effects stand beside it. It lacks classes for spending and access rights. |
| An agent's question on the Hub ([ADR-0036](../docs/adr/ADR-0036-an-agent-asks-through-a-question-result-and-the-hub-takes-the-answer.md)) | Keeps its own storage, hold and rules. It appears on the same card in the Inbox, without a D number. |
| `inbox.post` with kind `question` | Goes. It has no options and no answer. Kind `message` stays. |
| The notebook's lists of what waits and of links | Go. They are produced from the records. The rest of the state becomes the topic's brief. |
| Living reports in [the notebook design](post-hub-experience.md#read-a-living-report) | Become shelf items. |
| The notebook's journal | Becomes entries in the topic's timeline that only the owner sees, unless they share it. Giving somebody *May lead* is how they do, as [ADR-0039](../docs/adr/ADR-0039-topic-membership-gives-access-and-only-a-person-answers.md#before-sharing-is-built) reads it. |
| An epic's shared notebook | Becomes a topic tied to that epic. |

**The brief** has four parts: next act, owed, running and cautions. It holds at
most 6,000 characters, so that a new session does not have to be told twice.

**Numbers** count per topic. Outside its topic a number carries the topic's
name: "Checkout redesign D41". One count for the whole Hub would show everybody
how much happens in private topics. Counting per topic also lets a local topic
join a Hub without renumbering. A topic that continues an old notebook starts
above its last number, so D41 never means two things.

### Who may see what

**An entry has one home, and the home's audience sees it.** For a question in
a topic, that is the topic's members. For a question about a repository's work,
it is whoever may read that repository's work, as today.

Access on the Hub is per repository now
([`ViewerAccess`](../packages/hub/src/core/viewer/ports.ts)), so it cannot say
"these three people". Topics add a second check. It runs inside the query,
before anything is counted, sorted or paged.

- **A topic is private until its owner shares it.** Private topics appear in no
  list, count, search, daily page, chat or error text for anybody else.
  "Absent" and "hidden" give the same reply. Jig says at the start what this
  does not cover: "Private means hidden from the other people who use Jig.
  Whoever runs the Hub's machine can read it." One thing is disclosed by
  choice: the Hub's running numbers move with every write, so a person who
  watches them can tell that something was written, never where, by whom or
  what.
- **Sharing is with named people**, each with one role:

| Role | Sees | May |
| --- | --- | --- |
| *Asked* | Only the questions and tasks addressed to them, with the evidence those cite | Answer those, and comment on them |
| *Member* | The brief, all decisions and tasks, and the topic's shelf items | The same, and comment on everything |
| *May lead* | The same, and the journal | Also let their own session lead |
| *Owner* | Everything | Answer every question, share, end the topic |

- **To ask one person one thing,** nobody has to open a whole topic. The role
  *Asked* is enough.
- **A topic is enough to sign in.** Someone without any repository gets a
  session that reaches their topics and nothing else. Today the Hub refuses
  such a person. The owner sends the link. Jig sends no mail.
- **Preview.** Before sharing, the owner looks at the topic as that person will
  see it. Jig warns that the existing words and pages may name things the
  person cannot open, and says that comments passed to the agent reach the
  model provider of the person whose session leads.
- **A link to an issue or pull request adds no right.** Someone without access
  reads "a change you can't see", and no number or total that depends on it.
- **A token uses only its own topics.** A person issues, in the dashboard, a
  token that lets an agent create topics. It may use the topics it created and
  those the person named for it. Every other private topic stays closed to it.
  A token that an administrator's command made never reaches a topic. When a
  refresh replaces a token, the new one keeps the right, the named topics and
  those its predecessor created. A token issued separately has only what the
  person names for it. To name one, the person picks it by title among their own
  open topics when they make the token. The person also says whether a token is for an agent or
  for a program. Without an answer it counts as a program's
  ([ADR-0039](../docs/adr/ADR-0039-topic-membership-gives-access-and-only-a-person-answers.md#how-the-hub-tells-who-reports)).
- **An owner cannot leave without a successor.** When an owner's access ends
  first, the topic is frozen. An administrator then names a new owner. They see
  that a topic has none, not what it is called or holds.
- **Stopping to share** works at the next request. Open feeds and page links
  end, and questions asked of that person return to the owner.
- **Teams come later.** A Hub team has no list of members today, so Jig could
  check a team at each request but notify nobody in it.

### Asking

An agent that leads a topic asks up to five questions in one call. Jig checks
all of them before it hands out any number, so a refused batch leaves nothing
behind. Each question names who is asked, what it holds up and what happens
after each option. "By when" and "a phone is enough" are shown as not stated
when the agent left them out.

Each question also says whether named work stands still because of it, and
whether each option can be undone. The card shows whose claim it is: "The agent
on pine calls this a choice that can be undone." **The Hub, not the agent,
decides whether a question is protected.** The Hub holds the closed list of kinds that may be ordinary (`scope`,
`next-item`, `design`, `naming`, on `main` since #5666), and the agent's kind
only picks from it. A question is
protected when its kind is not on that list, when its act is `Authorize`, or
when an option does not say it can be undone.

The Hub cannot check what an agent will do after reading an answer, and "can be
undone" stays the agent's claim. So an ordinary answer is never an
authorization. It gives the agent no right it did not have, and every merge,
release, payment and access change keeps its own gate.

**Links** stay inside one topic, so a question in a shared topic can never hint
at a private one.

| Link | Meaning |
| --- | --- |
| *blocks* | D42 cannot be answered before D41 is answered or withdrawn. When D41 expires, D42 still waits. A circle is refused. |
| *replaces* | D38 takes the place of D21, and of its links. |
| *affects* | If D41 is "one page", D43 has no point. The card says so before the answer is sent. Jig closes D43 itself only from [step 6](#build-order) on. Until then the leading session withdraws it. |

An ordinary answer can never close, replace or waive a protected question. It
only marks it.

**An owner can set a daily number** of questions. Above it, Jig collects the
rest for one moment a day, unless work stands still. The agent then lists what
it decided by itself.

### Answering

**Who may answer:** the person asked, and the topic's owner. Nobody else, and
the same holds for changing an answer. A question about a repository's work also
needs the right to decide on that repository.

An answer is bound to a [digest](../GLOSSARY.md) of the wording, the options,
the effects and the exact shelf versions. If any of those change, the old
answer is refused and the card shows the difference. A newer version of a page
that the question does not cite changes nothing. The card only mentions it.

- **Several at once.** Questions asked in one call open as one page. The person
  picks on each and sends all picks with one press. The rest stay open.
- **Order.** Questions that stop work come first, then by due time, then the
  oldest.
- **The recommended option stands first,** on the card, in the comparison and in
  chat, whatever order the agent sent. The others keep the agent's order. One
  exception: an option that combines others ("both") stands after them. It is
  still marked as recommended. Which options it combines is a list the question
  holds beside the wording, as it holds evidence and effects, because
  `parked-decision/v1` has no field for it.
- **Not now.** Beside the options stand *Later*, *Ask someone else* and *Explain
  this*.
- **In one's own words.** "Neither, ask Sam first" goes to the leading session.
  It closes and frees nothing, until that session asks again or the person
  confirms an option.
- **The first answer counts.** Somebody who comes second sees it.
- **Changing an answer** adds a new one and keeps the old. It names the answer it
  changes, so a late press cannot overwrite a newer one. The card first says
  what has started: "Work began on this on Tuesday (#215)." The change stops
  nothing by itself. An answered question can be changed or replaced, never
  withdrawn.

An answer may close its question, free what it blocked, and reach the leading
session. **It never** merges, releases, spends, changes access, lifts a hold on
other work, or starts new work.

| Kind of answer | Where it can be given |
| --- | --- |
| An ordinary choice, [act `Decide`](../plugin/protocol/needs-and-answers.md), that can be undone | Dashboard, chat, or reported by an agent |
| Merge, release, spending, access rights, every act `Authorize`, any option that cannot be undone | First release: no question in Jig takes it. The card says where to do it. Later: only by the person's own confirmation, a click while signed in where Jig can prove that no agent reaches that browser, and otherwise a passkey over the exact text |

The *Merge* button of a pull request is no answer to a question. It stays the
request it is today, with its own confirmation and rights.

**An agent never answers.** There is no tool for it. An attempt is refused and
stands in the question's history. An agent that can drive the person's own
browser could still press a button there. That is why the first release takes
only choices that can be undone. Protected ones come when Jig can prove that no
agent reaches that browser, or when the person confirms the exact text with a
passkey.

#### How an answer gets the work going

An answer on a phone must not wait until somebody types in the agent's chat.

- **The leading session leaves a waiting command behind** when it stops:
  `jig topic wait`. No model runs meanwhile, so waiting costs nothing. The
  command ends a few minutes after the last answer, or when every question it
  named has ended: answered, withdrawn, expired or closed. The agent program
  then continues that session. It also ends, and says why, when the session
  loses the lead or the person loses access, when the person archives the topic
  or cancels the command, and
  at the time limit below, whether or not the machine could reach the Hub. A
  comment does not end it.
- **In the first release a wait ends with the token's life,** 24 hours at most,
  because an agent cannot renew its token. The command ends 30 seconds before it,
  to fetch what came until then. An answer that comes later, or that
  the session has not read by then, is kept, and the topic's next session picks
  it up. Once agents can renew their tokens, a wait lasts seven days at most.
- **Not every agent program continues** a session when a command ends. There
  the card says "Recorded. The agent on pine has not received it yet", and the
  person continues the chat.
- **Later,** a button *Continue this topic* starts the leading session on its
  own machine.

#### How a person hears of a question

Questions asked in one call send one push notice to the person asked: "3
questions wait". A question whose time passes sends one more. A notice names no
topic and quotes nothing, and a press opens the questions. It is a
[kind of its own](hub-mobile.md#notices-that-an-agents-questions-wait), which a
person switches on for each device, and it needs no repository. A reported answer
sends one too, to the person whose answer it is.

#### Reported answers

People often answer several questions at once in the chat of the agent that
asked. Refusing those answers would make them answer twice. So the leading
session may report them, when all of this holds:

1. The question is an ordinary choice that can be undone.
2. The session belongs to the person asked, or to the topic's owner. What one
   person types never counts as another's answer. A dispatched run and a
   program's token can never report.
3. The report quotes the person's message, or names the option they pressed in
   the agent's own dialog. One message may answer several questions, also as
   "your recommendations, except D12". The card shows the whole message only to
   the person who typed it and to the topic's owner. Everybody else sees the
   chosen option and that it was reported, because one message may answer
   questions that they may not see.
4. Where the agent program can hand typed messages to Jig before the agent
   reads them, Jig keeps the message itself, and the report has to point at it.
   *This is not built yet.* Until then the card says: "The quote comes from the
   agent. Jig did not see the message itself."
5. The report names one option for each question. When the message does not say
   which, Jig asks the person instead of recording an answer.
6. The card says "Reported by the agent". The person is told and can change it
   at once.
7. The question has no answer yet. A report changes none, also not one that was
   reported before. Only the person does.

One report holds one message. An answer that may not count is left out, the
others are recorded, and the reply names what was left out and why. If none may
count, nothing is written. The message is a text beside the log that can be
erased. The session does not hear its own report as news, but the next one does,
also when the first one has confirmed later answers. It stays unread until a
session after the one that reported it confirms it, or until the person changes
the answer: then only the change is news.
A page or front that is older than reported answers is told "somebody answered
this", and never that the person did.

This prevents mistakes. It is no proof against a hostile agent on the same
machine, which is why the second row of the table above has no such way.

### Tasks

A task lists its steps, the place, the minutes and what it holds up. What the
agent leaves out is named in one line, such as "Not stated: where, how long."
**It ends on the person's word**, and
the record says so: "Done, on your word". The leading session may look
afterwards and reopen the task with a reason: "The old key still works, so step
3 is open." The person's word, the reason and their next word all stay in the
history.

- **No token can say that a task is done.** The call is one of the person's own
  page, as for an answer.
- **A question or a task can wait for a task** in the same topic. It is free
  once the task is done or withdrawn. When the task is opened again, an open
  question waits again. An answer already given stays, and nobody can change it
  until the task is done again.
- **A task revised while the person has it open says so**, and *Done* for the old
  version is refused. *Read version 2* takes the place of *Done* until the new
  version stands on the card.
- **The card begins with where the task stands**, by the Hub's newest good read.
  What the page remembers of a press only adds to that.
- **Steps are text.** An address that begins with `https://` is a link that shows
  the whole address, and nothing in a step is ever run. Jig refuses a step, or
  words to the agent, that hold something in the form of a known token.
- **Ticks are the person's own.** They stay on the device, and no agent reads them.
- **A task is always ordinary.** Its *Done* approves nothing, so there is nothing
  to protect.

Later, a task can name a fact that the Hub already reads, such as a merged pull
request or a closed issue, and end by itself. Jig never runs a command that an
agent wrote because a person pressed "done".

### What Jig updates by itself

| Event | Jig | A person or the leading session |
| --- | --- | --- |
| A pull request merges, and the question said it would end then | Closes the question and says why | May reopen it |
| It merges, and the question said nothing | Marks the question | Revises or withdraws it |
| An answer frees other questions | Does so, as the card showed | |
| An answer makes another question pointless | Closes it, as the card showed | May reopen it |
| An answer changes | Reopens what only the old answer had closed. A question that something else closed too stays closed. | Handles work already done |
| The due time passes | Says so and reminds once | Answers |

Jig closes only what the question declared, and it keeps the cause of each
closing. It marks everything else. When somebody in the topic cannot read the
pull request, Jig does not close the question, because that would announce the
merge. It marks it for those who can, and for nobody else: no count, notice or
later question changes for the others. Closing it for the whole topic tells them
that something happened, so only the owner does that, after the card says who
would learn of it. Silence is never consent: a question may expire, and
then nothing was chosen.

### Leading and taking over

Only the leading session asks, revises and writes the brief. The lead is a
**term**, a number that goes up with each change of hands. A session gets a key
when it takes the lead, and every write needs that key. So a laptop that wakes
up cannot overwrite its successor, even after it has read the new number. There
is no timer, because a sleeping laptop would then lose its topic. A term does
end when its person loses the role that allows it, is removed or loses access,
and when the topic is frozen. Every write of the lead checks the term, the role
and the access again, and writes still waiting are then refused.

- **The owner's next session** takes the lead of the owner's own topic with one
  command, when its token is
  [marked for an agent](../docs/adr/ADR-0039-topic-membership-gives-access-and-only-a-person-answers.md#how-the-hub-tells-who-reports)
  and may use that topic. This happens whenever an agent's context fills up, so
  it is in the first release.
- **Another person** with the role *May lead* can take over, also while the
  first machine is off. The new session runs on that person's machine, accounts
  and rights. It receives the brief, the open questions, answers since the last
  reading, comments meant for the agent and the cited pages. It receives no
  transcript, credential or repository right. The dialog says that the topic's
  text now goes to that person's model provider.

### Working together

People share the topic, not the agent's session.

- They comment on a question, a page or a spot in a picture. A comment stays
  with the version it was made on.
- **A comment is for people** unless its writer turns on *Tell the agent*. Then
  the leading session reads it the next time it runs, marked as information
  from somebody else. It is never an order, and it starts and pays for nothing.
  The comment says whether the agent has received it.
- Nobody types into another person's agent, and no credentials are shared. An
  agent acts with its owner's rights, so writing to it would mean using them.

### The shelf

**Where files live.** Beside the Hub's database, each named by the hash of its
content. Pages stay readable when the machine that made them is off. The
database would grow by about 500 MB a week if it held them, and its
[recovery log](../GLOSSARY.md) never gives space back. On the measured items,
storing equal files once saved 32 percent.

**Before storing,** the machine and then the Hub look for secrets, missing
files, links to outside material and hidden files. The machine makes a picture
of the page for phone and desktop, and stores it with the version. A refusal
names the file, the place and the kind of match, never the value. A person can
clear a false alarm, such as an embedded typeface that looks like a key. An
agent cannot. The picture is made in a browser without credentials or network. A
machine without a browser adds the page without a picture, and then no question
can cite it.

#### Opening a page

A page comes from an agent, so Jig treats it as untrusted.

- It opens in a frame under Jig's own line: "Made by an agent. Nothing in this
  frame answers a question or approves anything."
- Every file is sent with a `sandbox` policy without `allow-same-origin`, and
  Jig's own page allows its frame no address but the shelf's. The page can run
  its scripts, but cannot reach Jig, cookies, storage, forms or the window
  around it.
- The same answer carries the destinations: scripts, styles, pictures, media,
  fonts and connections may come only from that version's own files, and forms
  go nowhere. This holds for every type, also SVG and PDF.
- A file's own address is never opened by itself, since a page without Jig's
  frame could send the browser anywhere. A link to a version opens Jig's page,
  which holds the frame. The Hub serves a file's bytes only to a request that
  the browser marks as coming from a frame, a picture, a video or a page's own
  parts, and sends every other one to Jig's page. The browser marks requests
  only over HTTPS or on the same machine, so the shelf needs one of the two.
- **What a sealed page can still do.** A test in Chrome made seventeen
  attempts to get out or to reach Jig. All succeed on a page without protection,
  and sixteen fail with it. Two of those need the rule on Jig's own page:
  otherwise a page can send its frame to an outside address. The one that still
  works is WebRTC, a direct connection between browsers, which Chrome has no
  policy against. A hostile page could use it to learn that somebody opened it,
  and from which address.
- **So a page from somebody else's session shows its picture first.** *Run this
  page* says what the page could learn. Pages of one's own sessions run at once.
  Such a page can still carry script taken from elsewhere, and then has the same
  reach.
- The controls for answering and commenting are Jig's and stand outside the
  frame. Jig accepts no message from inside, so a painted "Approve" button does
  nothing.
- **A question shows the stored picture, never the live page.** A question that
  compares options cites one picture for each option, or Jig refuses it.
  Otherwise the record could show one design while the person chose another.

This works on one machine with one host name. A second host name is safer and
optional.

**How long.** A version goes after 30 days, unless a person keeps it or a
question cites it. A cited version stays as long as its question. When a secret
is found later, Jig stops serving that file at once, in every version that holds
it. The bytes go even if a question cites them, and the record says why. Each
owner is told about their own pages only. A person's keep holds that one
version until they take it back.

**Sharing a page into a topic** shows the versions from then on. A question that
cites an older version shows that one version, not those between. Somebody who
is only *Asked* sees the versions that their own questions cite, and no others.

**A busy day.** Versions of one page are one row. Reports of one routine kind
fold into one closed row that says whether one of them found something. A page
rises when a question cites it, or a person keeps it or comments on it. New
pages notify nobody.

### In the dashboard

**The Inbox holds everything that waits for a person**, in four tabs. Each item
stands under exactly one kind. Each tab shows its count in a badge that looks
like the one in the menu, so it does not read as part of the name.

| Tab | Holds |
| --- | --- |
| *All* | Everything below |
| *Decisions* | Questions from topics and from runs, and what the Inbox asks today: publish this, lift this hold, one more round, did this write happen |
| *Tasks* | Acts only a person can do |
| *Merges* | Pull requests that are ready to merge, in the suggested order, and those that wait for this person's review |

- **All** has the groups *Waits for you*, *Pull requests*, *After another answer*,
  *Asked of others* and *Settled today*. It shows three pull requests at most and
  then a link to *Merges*, so a busy day does not bury a question.
- **On a phone, what needs a computer comes last,** in a group of its own called
  *Needs a computer*. There is no filter for it, because it would hide little
  else than tasks: on one busy topic, 11 of 13 open tasks needed a computer and
  21 of 23 questions did not. An item that does not say stays in its usual place.
- **The Merge page goes, and nothing on it is lost.** A pull request that is
  ready already stands in the Inbox today, with the same button. The suggested
  order, one's own order, its reason and the changed lines move to the tab. The
  confirmation of the exact commit and the rights stay as they are.
- **What is not ready stands in Work.** Its detail view gains the *Merge when
  ready* switch, which only the Merge page shows today. The page goes only after
  that. The tab says how many are not ready, with a link.
- **It waits only for somebody who may act.** A pull request counts in the Inbox
  of a person who may merge it or was asked to review it. Others find it in Work.
- **It covers every repository** the person may read, also when they chose to see
  fewer in the other pages. The Inbox does so today and Merge does not.
- **Old links keep working.** `#merge` opens the tab, and `#merge/<id>` opens that
  pull request in the Inbox. So do push notices and the shortcut.
- **One number.** The menu, the page title and the installed app's icon show the
  same count of what waits for me. Today the icon counts only ready pull
  requests.
- **History** is a link beside the title, not a tab: the tabs say what kind, and
  history says when. It opens a page with the same tabs and a search. What was
  settled today stays at the foot of the Inbox, so an answer does not vanish as
  it is sent.
- **Topics** and **Shelf** are new pages. On a phone the bar has Work, Inbox,
  Topics, Shelf and More, which holds Queue and Health. The shelf has the tabs
  *Highlights*, *Cited* and *Routine*.
- **One card per question** looks the same before the answer, after it and a
  year later. It shows the question, one status line, the recommendation, the
  options with their pictures, what it rests on, and what follows from the
  chosen option. The button names the answer: *Send "One page"*.
- An ordinary answer takes one press. What follows is already on the screen,
  and the answer can be changed. A signed-in act has a second step.
- An event changes the words of the status line. It moves nothing under the
  finger.

| State | Words |
| --- | --- |
| Evidence changed while reading | "This question now cites version 3. You read version 2." Both stand side by side. |
| Somebody was first | "Sam answered this today. Your answer was not recorded." |
| Reported by the agent | "Reported by the agent today at 16:05, from your chat with it." The message stands below it, as the agent quoted it. |
| Reported by the agent, for somebody else | "Reported by the agent today, as the answer of Sam." No word of the message. |
| The agent's report was first | "“One page” was reported by the agent today at 16:05, from your chat with it. Your answer was not recorded. Press again to change it." |
| No connection | "No connection to Jig. Your answer was not sent." |
| No connection, after a reply that was lost | "No connection to Jig. Your earlier answer may be recorded or not. Sending it again is safe." |
| Its basis changed | "D41 was answered differently after this. Please check that your answer still holds." |
| Task done | "Done, on your word, today at 16:05. The agent has not received it yet." |
| Task reopened | "Open again since today at 16:20." The agent's reason stands below it: "The old key still works, so step 3 is not done." |
| Task changed while reading | "Waits for you. This task changed while you read it. Version 2 stands now, and you read version 1." |
| Task, connected again after *Done* was not sent | "Waits for you. There was no connection to Jig. Your “Done” was not sent." Once the task shows a *Done*, the card says that instead. |
| Task changed, after words whose reply was lost | "Waits for you. This task changed while you read it. Version 2 stands now, and you read version 1. Your earlier words may be recorded or not." |
| No access, or absent | "This is not here. Either it does not exist, or it is not shared with you." |
| Empty topic | "Nothing stands here yet. The brief and the questions follow once an agent writes them." |
| Nobody leads | "No agent leads this topic." |
| Archived topic | "This topic is archived. It stays readable, and takes no question and no answer until its owner takes it back." |
| Topic with an entry from a newer Jig, after going back a release | "Something was left out here. A newer Jig wrote an entry in this topic that this one does not know, so Jig takes no answer here until the newer one is back." |
| The same, where the newer Jig marked it | "Something was left out here. A newer Jig wrote an entry in this topic that this one does not know. It changes nothing in what you see as open, so you can answer as usual." |
| Question or task of such a topic | "A newer Jig wrote an entry in this topic that this one does not know. It may change what is open, so Jig takes no answer here until the newer one is back." What came of a press, and an answer that is recorded, stand before it. |
| Machine off | "pine has not reported since 14:10. Your answer is recorded, and the agent there has not received it yet." |

### For agents and programs

Agents use the `jig` commands below. Each is one operation in the
[contract registry](../packages/protocol/src/contract/registry/). The same
operations come later as [MCP](../GLOSSARY.md) tools, because the installed Hub
[does not serve MCP yet](../packages/hub/README.md#a-token-for-an-agent).

| Command | MCP tool, later | Does |
| --- | --- | --- |
| `jig topic read` | `hub_topic_read` | Find or resume a topic, or read one question, task or page |
| `jig topic write` | `hub_topic_write` | Create a topic, take the owner's lead, update the brief, add to the journal, comment, withdraw a question, report an answer |
| `jig decision ask` | `hub_decision_ask` | Ask one to five questions |
| `jig task` | `hub_task_add` | Hand over a task, revise it, open it again with a reason, or withdraw it |
| `jig shelf add` | `hub_shelf_add` | Add a checked page and get its exact version |

- **Resuming is cheap.** The first reply holds the next act, counts, the first
  questions that wait and a cursor, in about 250 [tokens](../GLOSSARY.md). The
  brief is one more read, and the history another.
- **No asking in a loop.** An agent reads when it starts and when it goes on,
  with its cursor. A needless repeat says "No changes. Stop here." For the
  answers there is [`jig topic wait`](#how-an-answer-gets-the-work-going).
- **Every write** has a request key and names the revision it read. Sending it
  again returns the same receipt.
- **A file goes up on its own,** and the command then names the upload. An MCP
  tool is offered only when the Hub can serve it.
- **Refusals say what to do next.** Sharing, answering or marking done gives
  "Person required. Open Jig and sign in."
- **Runs that the Hub started** keep the one question result of ADR-0036 and
  cannot write to topics.
- **Other programs** get tokens for named topics and named operations. No token
  can answer, share, change an audience or hand over the lead.

`/jig:orchestrate` keeps its procedure and drops whole-file rewrites, hand
numbering and waiting lists. `/jig:decide` asks what it cannot settle.
`/jig:explain` puts its sheet on the shelf. `/jig:do-item` reads the decisions
linked to an item before it starts. `/jig:followup` adds a task for an act it
cannot do.

### In chat

This extends [the line in a team's chat](chat.md) to questions in a topic.

- Questions asked in one call are **one direct message, edited in place**. Each
  has a button per option, up to four, and "In my own words". After an answer
  the buttons give way to the result, also when somebody answered elsewhere.
- Signed-in acts have no button, only a link. Merges never happen in chat.
- Chat gets text, never pictures. Side by side opens in Jig. The topic's owner
  chooses `off`, `notice` ("A decision waits", with a link) or `full`. A
  private topic is always `off`, except for messages to its owner that the
  owner turned on. Chat keeps a copy that Jig cannot erase.
- A typed reply is never an answer. Jig says so at once: "This is not an answer
  yet. Use the buttons above."
- One morning message lists at most five questions. There is none on a day when
  nothing waits.
- A person needs a link between their chat account and their Jig sign-in. A
  login at the forge is not required for a question in a topic.
- The Hub keeps which message belongs to which call and person. When a send is
  not acknowledged, it looks in the chat for the call's identifier before it
  sends again, and where it cannot look it does not send again. A failed edit is
  tried a few times and then left. The question stays in the Inbox, and a press
  on an old button is checked against the question as it stands now.

### With the tracker

The Hub holds the decision, and the tracker holds the work. By default nothing
is written to the tracker. A topic's owner can turn on two things, and the card
then says so before the answer is sent:

- one comment on a linked issue with the question, the answer and the link;
- an issue for a task that somebody outside Jig has to do.

Both use the existing [governed writes](outbound-calls.md), and the owner needs
the right to write there themselves. The issue's readers may be more people than
the topic's members, which is why this is a choice. At each send the Hub checks
that the setting is on, that the person who turned it on still owns the topic
and may still write there. Otherwise nothing is sent and the card says so. The
card names the issue before the answer is sent. An answer given where no card
said so, in chat or reported, is written there only after the person who gave it
confirms.

### The daily page and analytics

The planned [edition](https://github.com/jig-harness/jig/issues/4761) reads
these records and stores none of its own. It gets the number, state, due time,
what waits and the link as facts, so it does not have to read them from text.
It shows a person only what that person may see.

### Measuring the pause

The aim is fewer and shorter pauses. The unit is the pause, never the person.

| Part of a pause | What shortens it |
| --- | --- |
| Needed → asked | Asking earlier, while other work goes on |
| Asked → delivered | A better moment or channel |
| Delivered → answered | Clearer options, better evidence, fit for a phone |
| Answered → resumed | A faster pick-up by Jig, which costs the person nothing |

- **Only work that stood still counts as held up.** Pauses that overlap on the
  same work count once. A question asked early that held up nothing is a
  success.
- **To ask less often,** each pause also keeps the kind of question, whether
  the recommendation was taken, whether it was asked again and why, and whether
  it became pointless. When people nearly always take the recommendation for a
  kind, Jig may propose a standing rule. That needs at least 20 answers over
  three weeks, never covers a signed-in act, and a person approves it.
- "First opened" is known only from a signed-in page. It is a bound and shown
  to nobody. Jig never derives minutes of reading.

**Jig shows no person's times to another person, and adds none up.** Other
people see the day of an ordinary answer, never the minute. A pause holds no
name, and its links to the question and the work are cut once the wait is over
and added up. Totals are per topic, or per repository for questions about its work,
split by week and kind of question. There is no total over all topics, because
the difference with what one can see would give a private topic away. Where fewer
than three people answered, only the parts that are Jig's own are stored: how
late it asked, how long delivery took, and how long it left an answer unread.
A total for the whole topic less the other kinds would give such a kind away. So
when one kind in a week has fewer than three people, no kind is shown for that
week, only the whole.

**A person may turn on their own weekly figures.** Only they see them, and they
can erase them. Without this, somebody who answers everything alone would learn
nothing about their own work.

All the rest is off until the Hub's owner turns it on, under the one switch
that [the analytics proposal](https://github.com/jig-harness/jig/pull/5514)
calls "waiting for people". Its rules hold here too. Turning it on is dated,
everybody can see it, and it never fills in earlier weeks. Turning it off erases
the totals. An organization gets a page to hand to its works council. Two things
are new: totals are split by kind of question and part of the pause, and a
person can have figures of their own.

### What Jig keeps about people

| Kept | Why | How long | Who sees it |
| --- | --- | --- | --- |
| Who was asked, who decided, and when | To answer "who chose this?" | While the topic lives | The topic's members, and the day only for ordinary answers |
| Comments, and words given with an answer | To know why | The same | The same |
| Who may see a topic | Access | Until removed | The owner and the members |
| Read positions and own figures | The person's own use | Until they erase them | That person |

- **A topic can end.** An archived topic goes after two years unless its owner
  keeps it. The owner is told a month before.
- **Erasing a person.** Their name, the words they wrote and their own pages go.
  The permanent recovery log holds only a random number for each person, so
  without the name it says that somebody chose, not who. A name that somebody
  else typed into their own words is not found by itself: the erasure lists the
  texts that match, and the owner of each topic removes them. Page files in older
  backups stay until the operator deletes those copies. Building this is part of
  step 2.
- **What cannot be prevented.** Whoever runs the Hub's machine can read its
  database and could work out times from it.

### Without a Hub

The same records work on one machine, as an append-only file under
`$JIG_HOME/topics/`, with the same names and commands. The local dashboard
shows them. Nothing keeps running
([ADR-0013](../docs/adr/ADR-0013-records-not-a-daemon.md)). There is no sharing
and no chat. Joining a Hub sends the same events under their own fixed keys, so
it is an import, and repeating it does no harm. From then on the machine writes
only to the Hub. A second copy that differs is refused, not merged. Answers from
before joining are history. They never count for a protected question, because
nobody was signed in.

When a Hub cannot be reached, the agent asks in its chat as it does today,
without a number. Later it adds the question and reports the answer, and the
card says when and where that was. It never keeps a second local truth.

### Did it help?

Two weeks of one topic's journal give the numbers before step 3: questions a
day, answers that had to be given twice, and the time from an answer until the
agent used it. The trial of step 3 goes on only when, over two weeks:

- no answer had to be given twice;
- an answer was used no later than before;
- the person was asked no more often;
- a new session needed nothing explained again.

### Limits

| Limit | Value to start with |
| --- | --- |
| Questions per topic | 60 an hour, 100 open |
| Writes per topic | 240 an hour, because each stays in the permanent log |
| New topics per person | 20 an hour |
| Wording of one question | 8 KiB, as today, so 40 KiB for one call. With its effects one question has 12 KiB, and one call 48 KiB |
| Tasks per topic | 60 an hour, 100 open |
| Words of one task | 24 KiB, 64 steps of 512 characters each |
| One shelf version | 64 MB (the largest measured was 31 MB) |
| Shelf versions per person | 200 a day |

A limit refuses with a reason. It never drops anything in silence.

## What must hold

Each line names the test that would catch its breach.

1. **Outsiders learn nothing about a topic.** Two Hubs, with and without a
   private one, give an outsider equal replies, except for the Hub's own running
   numbers. Those move with every write of any kind.
2. **Agents only report answers,** and only the person asked or the owner gives
   one. Every operation is tried on every kind of question by every role.
3. **A dispatched run cannot report.** A report with its credential is refused.
4. **An answer names what was read.** The question is revised between the read
   and the answer.
5. **Of two answers at once, one stands.** Both orders are run.
6. **Only declared effects follow.** All tables are compared before and after.
7. **An old lead writes nothing.** After a take-over its waiting writes are
   sent, and also new ones after it has read the new term.
8. **A page cannot read or answer anything.** A hostile page tries every known
   way out in three browsers, framed and opened by its own address. Each one
   that stays open is named above.
9. **Every file has the sandbox policy and names its destinations.** All types
   and all errors are asked for.
10. **Cited versions outlive 30 days.** The clock is set to day 31.
11. **Erased words stay erased.** An older backup is restored. One question of a
    call of five is erased, and the other four keep their history.
12. **Importing twice equals once.** The tables are compared, also after a break
    in the middle and after somebody else wrote in between.
13. **Revoked means at the next request.** Feed, page link and chat are tried.
14. **No reply joins a duration with a person.** A scan covers every operation,
    except a person's own figures. A week with a rare kind beside a common one
    gives away neither count nor time of the rare one.
15. **An erased person is a number.** Once the joining entry is erased, nothing
    that topics wrote says whose number it is.

## What this changes in earlier decisions

| Document | Change |
| --- | --- |
| [ADR-0039](../docs/adr/ADR-0039-topic-membership-gives-access-and-only-a-person-answers.md), a new decision record | Topic membership is a second source of access beside repository rights, and enough to sign in. Who may answer what. Why an ordinary choice is safe where agents can reach the dashboard. |
| [ADR-0036](../docs/adr/ADR-0036-an-agent-asks-through-a-question-result-and-the-hub-takes-the-answer.md) | Unchanged for runs the Hub started. A topic's question is another kind: its answer can be changed, and an ordinary one can be reported. |
| [ADR-0014](../docs/adr/ADR-0014-addresses-are-derived-and-requests-are-records.md), [ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md) and [ADR-0023](../docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md) | A topic's ordinary question is a new path beside the ones they allow. Their paths stay. |
| [ADR-0022](../docs/adr/ADR-0022-a-chat-bridge-turns-a-click-into-one-request.md) and [chat](chat.md) | A question in a topic may be answered by a linked Jig sign-in without a login at the forge. |
| [Notebooks in the Hub](post-hub-experience.md) | The orchestration notebook no longer stays on its machine. Reports may run scripts in the sealed frame, also with one host name. A shared entry needs access to the topic, and each source still guards its own facts. |
| [Merging from the dashboard](merge-from-dashboard.md), the [Merge view](dispatch-dashboard.md) and [the dashboard on a phone](hub-mobile.md) | On the Hub, Merge is a tab of the Inbox. The act, its words and its checks stay. The app's icon counts everything that waits for the person. |
| [Analytics](https://github.com/jig-harness/jig/pull/5514) | Pauses are split by kind and part, and a person can have their own figures. |

## Build order

Each step ships alone. The epic
[#5645](https://github.com/jig-harness/jig/issues/5645) is the work up to the
first release: the Inbox's part, which stands beside these steps, and steps 1
to 3 with the trial. The later steps go to a follow-up epic, and only after the
trial helped.

1. **The decision records** above.
2. **Storage without a writer**: the tables, the shelf folder and its backup.
3. **Ask and answer.** The first release, for one owner and their private
   topics: ordinary choices, tasks that end on the person's word, *blocks* and
   *replaces*, the batch page in the Inbox, the topic page, a push notice,
   reported answers, `jig topic wait`, and the owner's next session taking the
   lead. The commands above, all but `jig shelf add`. A question cites no shelf
   version yet and compares no pictures: what it rests on is text and links.
   `/jig:orchestrate` uses it for one real topic, whose open questions are asked
   again under new numbers. The topic starts above the last decision and task
   number the notebook gave out, closed ones too. It needs a Hub. *Go on only
   when [the trial](#did-it-help) helped.*
4. **The shelf** and citations, with pictures on the card.
5. **The local form** and joining a Hub.
6. **Automatic updates**: a merged pull request or an answer closes what said so.
   The daily page reads the records.
7. **Sharing** with named people, comments, and taking over by another person.
   *Try it with one real colleague before going on.*
8. **Chat.**
9. **Pauses**, behind the switch.
10. **Later:** signed-in acts (with that proof or a passkey), *Continue this topic*, tasks that end on a fact,
    tracker writes, teams, proposed standing rules, MCP tools.

**Beside these steps,** the Inbox gets its tabs, Work gets the switch, and then
the Inbox takes in Merge. That needs no new table and no topic, so it can ship
first. The history page follows the tabs as a piece of its own. Until then the
pull requests that ended stay in Work.

The old notebook keeps working for everybody else until step 5 is done.

## Left out

- **A shared agent session.** Writing to someone's agent means using their
  rights.
- **An answer tool for agents**, also one that always refuses. Its presence
  would invite the attempt.
- **Presence** ("Robin is looking"), and any page, ranking or count per person.
- **Merging from chat**, as [chat](chat.md) already decides.
- **Automatic rules from past answers.** Jig proposes, and a person approves.
- **Importing transcripts** or old notebooks. Their text was not written for
  readers.
- **A drawn graph of decisions.** Indented lists show what waits for what. A
  graph can follow if a real topic needs it.

## Review

On 2026-12-29 two model readers with fresh context, which had not written the
design, examined an uncommitted draft on top of `201be96095`. One read it as a
daily user, an invited colleague, the engineer of step 3 and a person
responsible for privacy. The other held it against the code. The pull
request's review app reviewed commit `2d08d26d35` the same day.
