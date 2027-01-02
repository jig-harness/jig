# Topics, decisions, tasks and the shelf: the schema

**What problem this solves.** The Hub stores work on repositories. It has no
place for a question that belongs to no repository, for the people a topic is
shared with, or for a page a decision rests on. This chapter gives the tables
for [the design](topics-and-decisions.md), the queries they serve, how they
ship and how words can be erased again.

The SQL below ran after steps 1 to 13 on both SQLite and PostgreSQL 18. Both
refused a second owner, a second lead, a second D41, a link into another topic,
an answered question that is withdrawn, an answer to a wording that was never
asked, an answer with another digest than its wording's, and a *blocks* link
that names an option. To repeat it, turn foreign keys on first
(`PRAGMA foreign_keys=ON;` in SQLite, which checks foreign keys only when a
connection enables them), run the block under [step 14](#step-14) and try each
of these inserts. Measured on a 400,000-row database: step 14 held its locks
for 2 to 9 ms on SQLite and 189 to 214 ms on PostgreSQL 18, and start
verification took about 39 ms on SQLite and 227 ms on PostgreSQL 18. Canonical
recovery-log entries measured 734 B for first topic creation, 933 B for one
ask, 3,045 B for five asks in one entry, 1,357 B for one answer, and 1,198 B
for a shelf item with version, attach, citation and comment.

## What the Hub does today

- The schema's steps are in
  [`migrations/`](../packages/hub/src/storage/migrations/). This is step 14. A
  database must have exactly the version of its release
  ([`version.ts`](../packages/hub/src/storage/version.ts)).
- A permanent [recovery log](../GLOSSARY.md) takes each change first, with the
  rows before and after
  ([`row-changes.ts`](../packages/hub/src/storage/row-changes.ts)). It refuses
  deletion ([`sqlite.sql`](../packages/hub/src/recovery-log/sqlite.sql)).
  **A word in a column can therefore never be erased.**
- Words that must be erasable are *evidence*, stored beside the log and named
  by a digest. A mark of each erasure survives a restore
  ([`evidence.ts`](../packages/hub/src/storage/evidence.ts),
  [`purged.ts`](../packages/hub/src/storage/purged.ts)). Inbox messages work
  this way already. One write to the log carries up to five such objects in one
  transaction (`sqlite-redo-v2` in `decided_transition`,
  [`port.ts`](../packages/hub/src/recovery-log/port.ts)); the writes to a
  topic use this form for their texts, also for a single one, and every other
  write keeps `sqlite-redo-v1` byte for byte.
- `partition_head` allows five kinds of partition. A new kind means rebuilding
  that table, so topics use the existing `work` partition.

## Tables, records or files

| What | Where | Why |
| --- | --- | --- |
| Topics, members, lead, questions, answers, links, shelf, comments | New tables | Lists join, filter and sort them, and the database itself can refuse a second owner or lead. |
| Every word somebody wrote | Evidence, by digest | It can be erased. It is read only with its entry. |
| Timeline and change feed | `event_record`, new family `topic-event` | One entity per topic, one revision per event. The existing key and index serve both reads. |
| Topic person numbers | Erasable `recovery_evidence` (`topic-person:<num>`, revision 1) bound directly to a fresh random 128-bit `person:<32-hex>`, with zero `event_record` or `recovery_entry` rows | Keeps person identifiers out of the permanent log through topic columns, writes zero binding data to the permanent log, survives backup/restore and synchronous standby, does not free a number when its joining entry is missing (this rests on its 128 random bits, not on a list), and lets `#5705` erase the joining entry cleanly. |
| Text for lists and search, read positions, pauses | A companion file outside log and backup, as [Web Push](../packages/hub/src/push/store.ts) has | Personal or short-lived. It can be rebuilt, except for pauses, their totals and a person's own figures. |
| Weekly totals of pauses | The same companion file | They must go when the switch is turned off. `period_summary`, the Hub's place for totals, is copied into the permanent log. |
| Bytes of shelf pages | Files beside the database, named by SHA-256 | See [growth](#growth). |

Each evidence object carries 16 random bytes, so an erased text cannot be
guessed from its digest. Digests of names are keyed with a secret of the Hub.
An agent's own word for a kind of question is such a text too. The column holds
only the Hub's verdict, `ordinary` or `protected`. A column that names an
option holds a key that the Hub gives it. The agent's own option identifier can
spell a word, so it stays in the evidence, and the key stays with it across
revisions. A `class` in the companion file is a code from the Hub's list of
kinds, or `other`.

**Five questions in one call are one write,** and each wording is its own
evidence object, so one can be erased and the others keep their history. Step 2
widens a recovery-log write to carry up to five independently erasable texts in
one transaction (`sqlite-redo-v2` manifest hashed in `entry_digest`, with no
PostgreSQL routine or grant change), so all five exist or none. The release
that brought step 14 can replay them, and `decision.ask` came after it. Each
text holds 16 random bytes, because the digest of an erased text stays in the
log and a short text could be guessed from it. It is read through
`readVerifiedEvidence`
([`evidence.ts`](../packages/hub/src/storage/evidence.ts)).

**People** in the topic, decision, task and shelf tables appear as a Hub-local
random 128-bit number `person:<32 lowercase hex>`, drawn from the operating
system (and sessions in `session_id` or `reporter` as
`session:<32 lowercase hex>`), never derived from a name, address or account.
Each person is bound directly to a fresh random number by writing
`{ v: 1, personNumber, principalId, salt }` (16 random salt bytes) only to
erasable `recovery_evidence` under `topic-person:<num>` revision 1
(`storeEvidence`, zero `recovery_entry` and zero `event_record` rows appended at
binding time). Because there is no reusable pool of pre-allocated numbers, a
missing joining entry does not free its number for another person. No list of
given numbers is kept, so for a missing entry this rests on the 128 random bits
of each number. A person bound afresh after their own entry is genuinely gone
gets a new number and has lost access to the old number's topics, whereas an
unreadable or late joining-entry store refuses and binds nothing. Sign-in writes zero
evidence; the first lookup after a start reads all live joining entries in one
prefix read and all `topic-person:` purge markers in one range read. On SQLite,
the first prefix read after a start checks `recovery_evidence` and its index
(`PRAGMA integrity_check('recovery_evidence')`, once after it passes) and
refuses if not whole; while the table or its index is damaged, nobody's number
is found (including intact people) until it is repaired and restarted. Any
`topic-person:` entry with corrupted bytes, invalid JSON, a malformed key, a
non-1 revision, or a doubled binding counts as damaged: intact people keep
serving, while unbound lookups and new bindings fail (`damaged-joining-entry`)
until an operator repairs the entry from an intact copy and restarts or removes
a well-formed number with `removeTopicPerson` (which takes effect without a
restart and permanently loses that person's topics; a malformed key or non-1
revision can only be repaired, not removed, and changing the `topic-person:`
prefix in both row and index alike, changing `instance_id` by hand, or
rewriting an entry's payload and digest together to a valid one for another
person stays open, see
[hub storage](hub-storage/README.md#topic-person-numbers)).
Reads resolve `principalId` to `person:<32-hex>` outside SQL from the hydrated
map (re-checking `applied_purge`), keeping all reader query plans on their
indexes and returning identical empty/absent replies (including
`{ items: [], more: false }` for bounded readers) when a person has no number or
was erased. **Note for the first route:** the storage readers hand up raw
`person:<32-hex>` numbers in their returned rows (`assignee`, `owner`,
`keptBy`); the first route that exposes those rows must take them out before
replying. The redo codec parses migrations from step 14 onward directly and
refuses any non-conforming value in a `/*P*/` column or any unparseable DDL
statement, while the schema check requires every recorded column from step 14
onward to carry `/*P*/` or stand on `NON_PERSON_TOPIC_COLUMNS`. This change
covers what topics write; records from before topics are unchanged and are a
matter of their own (see
[hub storage](hub-storage/README.md#topic-person-numbers)).

## Step 14

`/*P*/` marks a column that can identify a person. No column holds free text.
An issue or pull request has no foreign key, because it lives in the partition
of its source.

```sql
-- Words are evidence beside the log. A column here holds only their digest.
CREATE TABLE topic (
  p TEXT NOT NULL CHECK(p='work'), topic_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('active','archived','frozen','deleted')),
  chat TEXT NOT NULL CHECK(chat IN ('off','notice','full')),
  audience_rev BIGINT NOT NULL CHECK(audience_rev>0), seq BIGINT NOT NULL CHECK(seq>0),
  last_decision BIGINT NOT NULL CHECK(last_decision>=0), last_task BIGINT NOT NULL CHECK(last_task>=0),
  text_rev BIGINT NOT NULL CHECK(text_rev>0), text_digest TEXT NOT NULL,
  changed_ms BIGINT NOT NULL, ends_ms BIGINT, PRIMARY KEY(p,topic_id)
);
CREATE TABLE topic_member (
  p TEXT NOT NULL, principal TEXT NOT NULL /*P*/, topic_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('owner','may-lead','member','asked')),
  PRIMARY KEY(p,principal,topic_id), FOREIGN KEY(p,topic_id) REFERENCES topic
);
CREATE INDEX topic_members ON topic_member(p,topic_id,principal);
CREATE UNIQUE INDEX one_owner ON topic_member(p,topic_id) WHERE role='owner';
-- A term belongs to one session, which proves it with a key it got when it took the lead.
CREATE TABLE topic_lead (
  p TEXT NOT NULL, topic_id TEXT NOT NULL, term BIGINT NOT NULL CHECK(term>0),
  principal TEXT NOT NULL /*P*/, session_id TEXT NOT NULL /*P*/, key_digest TEXT NOT NULL, seen_seq BIGINT NOT NULL CHECK(seen_seq>=0),
  taken_ms BIGINT NOT NULL, ended_ms BIGINT, ended_why TEXT CHECK(ended_why IN ('handed-over','taken-over','released','removed','frozen')),
  PRIMARY KEY(p,topic_id,term), FOREIGN KEY(p,topic_id) REFERENCES topic,
  CHECK((ended_ms IS NULL)=(ended_why IS NULL))
);
CREATE UNIQUE INDEX one_lead ON topic_lead(p,topic_id) WHERE ended_ms IS NULL;
-- A decision or a task. `policy` is a closed code that the Hub works out; `stopped`
-- says that named work stands still. `batch_id` names the call that asked it.
CREATE TABLE ask (
  p TEXT NOT NULL, ask_id TEXT NOT NULL, topic_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('decision','task')), number BIGINT NOT NULL CHECK(number>0),
  revision BIGINT NOT NULL CHECK(revision>0), content_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('open','answered','checking','done','replaced','withdrawn','expired')),
  policy TEXT NOT NULL CHECK(policy IN ('ordinary','protected')), recommended TEXT, batch_id TEXT NOT NULL,
  device TEXT NOT NULL CHECK(device IN ('phone','computer','unstated')), assignee TEXT NOT NULL /*P*/,
  stopped INTEGER NOT NULL CHECK(stopped IN (0,1)), term BIGINT, answer_no BIGINT NOT NULL CHECK(answer_no>=0),
  asked_ms BIGINT NOT NULL, due_ms BIGINT, expires_ms BIGINT, closed_ms BIGINT,
  PRIMARY KEY(p,ask_id), UNIQUE(p,topic_id,kind,number), UNIQUE(p,topic_id,ask_id),
  FOREIGN KEY(p,topic_id) REFERENCES topic,
  CHECK((closed_ms IS NULL)=(state IN ('open','checking'))),
  CHECK(kind='task' OR CASE state WHEN 'answered' THEN answer_no>0 WHEN 'withdrawn' THEN answer_no=0 ELSE TRUE END),
  CHECK(CASE kind WHEN 'task' THEN state NOT IN ('answered','replaced') ELSE state NOT IN ('checking','done') END)
);
CREATE INDEX ask_waiting ON ask(p,assignee,stopped DESC,due_ms,asked_ms) WHERE closed_ms IS NULL;
CREATE INDEX ask_topic ON ask(p,topic_id,closed_ms,kind,number);
CREATE INDEX ask_expiry ON ask(p,expires_ms) WHERE closed_ms IS NULL AND expires_ms IS NOT NULL;
-- Every wording ever asked, never changed. Each has its own evidence object.
CREATE TABLE ask_revision (
  p TEXT NOT NULL, ask_id TEXT NOT NULL, revision BIGINT NOT NULL CHECK(revision>0), content_digest TEXT NOT NULL,
  text_object TEXT NOT NULL, asked_ms BIGINT NOT NULL,
  PRIMARY KEY(p,ask_id,revision), UNIQUE(p,ask_id,revision,content_digest), FOREIGN KEY(p,ask_id) REFERENCES ask
);
-- An answer, or a task's "done". `reporter` is the session that reported it.
CREATE TABLE ask_answer (
  p TEXT NOT NULL, ask_id TEXT NOT NULL, answer_no BIGINT NOT NULL CHECK(answer_no>0),
  revision BIGINT NOT NULL, content_digest TEXT NOT NULL, option_id TEXT NOT NULL,
  actor TEXT NOT NULL /*P*/, reporter TEXT /*P*/, how TEXT NOT NULL CHECK(how IN ('browser','chat','reported','machine')),
  text_digest TEXT, recorded_ms BIGINT NOT NULL,
  outcome TEXT CHECK(outcome IN ('confirmed','not-done','on-word')), checked_ms BIGINT,
  PRIMARY KEY(p,ask_id,answer_no),
  FOREIGN KEY(p,ask_id,revision,content_digest) REFERENCES ask_revision(p,ask_id,revision,content_digest),
  CHECK((how='reported')=(reporter IS NOT NULL))
);
CREATE INDEX answers_since ON ask_answer(p,recorded_ms,ask_id);
-- Both ends lie in one topic. With an option, only that answer has the effect.
CREATE TABLE ask_link (
  p TEXT NOT NULL, topic_id TEXT NOT NULL, ask_id TEXT NOT NULL, relation TEXT NOT NULL CHECK(relation IN ('blocks','replaces','affects')),
  peer_id TEXT NOT NULL, option_id TEXT NOT NULL DEFAULT '', closes INTEGER NOT NULL CHECK(closes IN (0,1)),
  PRIMARY KEY(p,ask_id,relation,peer_id,option_id), CHECK(ask_id<>peer_id), CHECK(relation='affects' OR option_id=''),
  FOREIGN KEY(p,topic_id,ask_id) REFERENCES ask(p,topic_id,ask_id), FOREIGN KEY(p,topic_id,peer_id) REFERENCES ask(p,topic_id,ask_id)
);
CREATE INDEX ask_link_peer ON ask_link(p,peer_id,relation,ask_id);
-- Why an ask is closed by something else. It reopens when its last live cause ends.
-- `source` is the question that was answered, or the issue or pull request.
CREATE TABLE ask_cause (
  p TEXT NOT NULL, ask_id TEXT NOT NULL, cause TEXT NOT NULL CHECK(cause IN ('answer','merged','closed')),
  source TEXT NOT NULL, cause_no BIGINT NOT NULL,
  applied_ms BIGINT NOT NULL, ended_ms BIGINT,
  PRIMARY KEY(p,ask_id,cause,source,cause_no), FOREIGN KEY(p,ask_id) REFERENCES ask
);
CREATE TABLE subject_link (
  p TEXT NOT NULL, topic_id TEXT NOT NULL, entry_id TEXT NOT NULL, source_p TEXT NOT NULL, item TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('about','holds-up')), ends_on TEXT CHECK(ends_on IN ('merged','closed')),
  PRIMARY KEY(p,entry_id,source_p,item,role), FOREIGN KEY(p,topic_id) REFERENCES topic
);
CREATE INDEX subject_entries ON subject_link(p,source_p,item,entry_id);
CREATE INDEX topic_subjects ON subject_link(p,topic_id,role);
CREATE TABLE shelf_item (
  p TEXT NOT NULL CHECK(p='work'), shelf_id TEXT NOT NULL, owner TEXT NOT NULL /*P*/,
  name_digest TEXT NOT NULL, series_digest TEXT, latest BIGINT NOT NULL CHECK(latest>0),
  PRIMARY KEY(p,shelf_id), UNIQUE(p,owner,name_digest)
);
-- A file that turned out to hold a secret. No version may serve it again.
CREATE TABLE shelf_banned (p TEXT NOT NULL CHECK(p='work'), file_digest TEXT NOT NULL, banned_ms BIGINT NOT NULL, PRIMARY KEY(p,file_digest));
-- The manifest, a file itself, names each file by its SHA-256. `finding` says that a
-- routine report found something; `cleared_by` that a person cleared a false alarm.
CREATE TABLE shelf_version (
  p TEXT NOT NULL, shelf_id TEXT NOT NULL, version BIGINT NOT NULL CHECK(version>0),
  media TEXT NOT NULL CHECK(media IN ('page','picture','pdf','video','folder')),
  manifest_digest TEXT NOT NULL, still_digest TEXT, bytes BIGINT NOT NULL,
  text_digest TEXT NOT NULL, session_id TEXT /*P*/, cleared_by TEXT /*P*/,
  finding INTEGER NOT NULL CHECK(finding IN (0,1)), made_ms BIGINT NOT NULL,
  kept_by TEXT /*P*/, expires_ms BIGINT, removed_ms BIGINT, removed_why TEXT CHECK(removed_why IN ('expired','deleted','erased','secret')),
  PRIMARY KEY(p,shelf_id,version), FOREIGN KEY(p,shelf_id) REFERENCES shelf_item,
  CHECK((removed_ms IS NULL)=(removed_why IS NULL)), CHECK(kept_by IS NULL OR expires_ms IS NULL)
);
CREATE INDEX shelf_expiry ON shelf_version(p,expires_ms) WHERE removed_ms IS NULL AND expires_ms IS NOT NULL;
-- Versions before `from_version` stay private. Citing an older one shows that one only.
CREATE TABLE topic_shelf (
  p TEXT NOT NULL, topic_id TEXT NOT NULL, shelf_id TEXT NOT NULL, from_version BIGINT NOT NULL CHECK(from_version>0),
  pinned INTEGER NOT NULL CHECK(pinned IN (0,1)), changed_ms BIGINT NOT NULL,
  PRIMARY KEY(p,topic_id,shelf_id), FOREIGN KEY(p,topic_id) REFERENCES topic,
  FOREIGN KEY(p,shelf_id,from_version) REFERENCES shelf_version(p,shelf_id,version)
);
CREATE INDEX topic_shelf_recent ON topic_shelf(p,topic_id,pinned DESC,changed_ms DESC,shelf_id);
CREATE INDEX shelf_topics ON topic_shelf(p,shelf_id,topic_id);
CREATE TABLE citation (
  p TEXT NOT NULL, ask_id TEXT NOT NULL, revision BIGINT NOT NULL, shelf_id TEXT NOT NULL, version BIGINT NOT NULL,
  option_id TEXT NOT NULL DEFAULT '',
  PRIMARY KEY(p,ask_id,revision,shelf_id,version,option_id),
  FOREIGN KEY(p,ask_id,revision) REFERENCES ask_revision, FOREIGN KEY(p,shelf_id,version) REFERENCES shelf_version
);
CREATE INDEX cited_by ON citation(p,shelf_id,version);
CREATE TABLE entry_comment (
  p TEXT NOT NULL, comment_id TEXT NOT NULL, topic_id TEXT NOT NULL, entry_id TEXT NOT NULL, entry_version BIGINT,
  author TEXT NOT NULL /*P*/, session_id TEXT /*P*/,
  to_agent INTEGER NOT NULL CHECK(to_agent IN (0,1)), text_rev BIGINT NOT NULL, text_digest TEXT NOT NULL,
  created_ms BIGINT NOT NULL, removed_ms BIGINT,
  PRIMARY KEY(p,comment_id), FOREIGN KEY(p,topic_id) REFERENCES topic
);
CREATE INDEX comments_on ON entry_comment(p,topic_id,entry_id,created_ms,comment_id);
-- Set by the first topic or shelf write and never unset: the way back to schema 13 ends here.
CREATE TABLE topics_used (singleton BIGINT PRIMARY KEY NOT NULL CHECK(singleton=1), first_ms BIGINT NOT NULL);
```

**On PostgreSQL** the same step is used, with `BIGINT` for `INTEGER`
([`postgres/schema.ts`](../packages/hub/src/storage/postgres/schema.ts)).
Queries write `NULLS LAST`, because the two databases differ there.

Each new table also joins the list of recorded tables in `row-changes.ts`, the
contract in [`hub-storage/`](hub-storage/README.md), and the tests of the
PostgreSQL schema and of replay.

**What the writers hold, and no constraint can.** Each is checked in the write
transaction, and replay tests hold it.

- `ask.revision` and `ask.content_digest` are those of the `ask_revision` row
  written with them.
- The current answer is the `ask_answer` row numbered `ask.answer_no`, inserted
  by the same write that sets the number.
- An `entry_id` in `subject_link` and `entry_comment` is a question of that
  topic, a shelf item that the topic holds, or the topic itself. A writer reads
  it first and refuses any other.
- Replacing a question moves its *blocks* links to the successor, so nothing
  waits on a replaced one. A link that would close a circle is refused.
- A citation's `option_id` is empty, or names the option that the version shows.
  The wording's digest covers it, so an old card can rebuild the comparison.
- `shelf_version.kept_by` is a person's keep and clears `expires_ms`. Taking it
  back sets a new one. A cited version stays whatever `expires_ms` says, and
  `topic_shelf.pinned` only orders a topic's page.

**The companion file** has mode 0600. `/*T*/` is free text, rebuilt from the
evidence.

```sql
-- `later` holds the questions a person put off.
CREATE TABLE later (viewer TEXT NOT NULL /*P*/, ask_id TEXT NOT NULL, until_ms BIGINT NOT NULL, PRIMARY KEY(viewer,ask_id));
CREATE TABLE seen (viewer TEXT NOT NULL /*P*/, topic_id TEXT NOT NULL, seq BIGINT NOT NULL, PRIMARY KEY(viewer,topic_id));
CREATE TABLE entry_text (entry_id TEXT PRIMARY KEY NOT NULL, topic_id TEXT NOT NULL, revision BIGINT NOT NULL, words TEXT NOT NULL /*T*/);
CREATE TABLE lead_heard (topic_id TEXT PRIMARY KEY NOT NULL, term BIGINT NOT NULL, heard_ms BIGINT NOT NULL);
-- One wait. `entry`, the way to the answer, goes once the wait is over and added up.
CREATE TABLE pause (
  pause_id TEXT PRIMARY KEY NOT NULL, entry TEXT UNIQUE, scope TEXT NOT NULL, class TEXT NOT NULL, day BIGINT NOT NULL,
  needed_ms BIGINT, asked_ms BIGINT NOT NULL, delivered_ms BIGINT, notified_ms BIGINT, opened_ms BIGINT,
  answered_ms BIGINT, picked_ms BIGINT, resumed_ms BIGINT, bounds TEXT NOT NULL,
  ended TEXT CHECK(ended IN ('answered','withdrawn','pointless','settled','expired')), followed INTEGER, together INTEGER,
  again TEXT CHECK(again IN ('wording','evidence','too-little')), moved INTEGER NOT NULL, device TEXT NOT NULL, place TEXT
);
CREATE TABLE pause_hold (pause_id TEXT NOT NULL, work TEXT NOT NULL, from_ms BIGINT NOT NULL, to_ms BIGINT, PRIMARY KEY(pause_id,work,from_ms));
-- A person's own figures, only while that person keeps them turned on.
CREATE TABLE own_pause_week (viewer TEXT NOT NULL /*P*/, week_ms BIGINT NOT NULL, class TEXT NOT NULL, stats TEXT NOT NULL, PRIMARY KEY(viewer,week_ms,class));
-- `class` here and above is the Hub's code for a kind, `other`, or empty; never an agent's word.
-- At most three keyed marks of who answered, per group and week. They go when the week is added up.
CREATE TABLE pause_answerers (scope TEXT NOT NULL, class TEXT NOT NULL, week_ms BIGINT NOT NULL, mark TEXT NOT NULL, PRIMARY KEY(scope,class,week_ms,mark));
-- One row per call and person: which chat message shows it, and how the last send went.
CREATE TABLE chat_message (batch_id TEXT NOT NULL, viewer TEXT NOT NULL /*P*/, message_ref TEXT, tries BIGINT NOT NULL, PRIMARY KEY(batch_id,viewer));
-- Weekly totals. An empty `class` is the topic as a whole. They go after 400 days, or when the switch is turned off.
CREATE TABLE pause_week (scope TEXT NOT NULL, class TEXT NOT NULL, week_ms BIGINT NOT NULL, stats TEXT NOT NULL, PRIMARY KEY(scope,class,week_ms));
```

## Queries

Timed on made-up rows for ten busy machine-years, in memory. *What waits for me*
took 0.35 ms for a person with 350 open questions. The others stayed below
0.03 ms. The Hub gathers no statistics (`ANALYZE`), so the times are without
them. That matters: written with `EXISTS`, the first query made SQLite take the
wrong index and needed 10 ms. A test has to hold the index each query uses.

| Question | Served by |
| --- | --- |
| What waits for me? | `ask_waiting`, the member key, `ask_link_peer` |
| One topic page | `ask_topic`, the key of `event_record` for all events of the timeline (only for *Owner* and *May lead*), and for the page the journal entries alone, told apart by the kind that the Hub wrote with each event. A *Member* gets the brief and the questions, and nothing of the journal: no entry, no number of them and no sign that there are any. Whoever was only *Asked* gets no page |
| The shelf of a topic, one row per item | `topic_shelf_recent`, then the version key |
| Which open questions does this merged pull request touch? | `subject_entries` |
| What does an answer free or close? | The key of `ask_link` |
| D41 of a topic | The unique key on topic, kind and number |
| What did they see when they chose? | The keys of `ask_answer`, `citation` and `shelf_version` |
| May I open this page version? | `shelf_topics`, the member key, `cited_by` |

The reader stands inside the query, before anything is counted or paged. Bounded list readers without a separate count or cursor (`topicShelfItems`, `openAsksForSubject`, `answerEffects`, `answerEvidence`) read one row past their limit and report whether more rows exist rather than cutting in silence; release 2's writer enforces a refusing limit on links and citations. This
one lists what waits:

```sql
SELECT a.ask_id FROM ask a
JOIN topic t ON (t.p,t.topic_id)=(a.p,a.topic_id) AND t.state='active'
JOIN topic_member m ON (m.p,m.principal,m.topic_id)=(a.p,:me,a.topic_id)
WHERE a.p='work' AND a.assignee=:me AND a.closed_ms IS NULL AND NOT EXISTS (
  SELECT 1 FROM ask_link l JOIN ask b ON (b.p,b.ask_id)=(l.p,l.ask_id)
  WHERE l.p=a.p AND l.peer_id=a.ask_id AND l.relation='blocks'
    AND b.state NOT IN ('answered','done','withdrawn'))
ORDER BY a.stopped DESC,a.due_ms NULLS LAST,a.asked_ms,a.ask_id LIMIT 50;
```

Writing an answer is another test, because the owner may answer for somebody
else. It runs in the write transaction, and the write goes on only when it finds
the row:

```sql
SELECT a.ask_id FROM ask a
JOIN topic t ON (t.p,t.topic_id)=(a.p,a.topic_id) AND t.state='active'
JOIN topic_member m ON (m.p,m.principal,m.topic_id)=(a.p,:actor,a.topic_id)
WHERE a.p='work' AND a.ask_id=:ask AND a.kind='decision' AND a.policy='ordinary'
  AND a.state IN ('open','answered') AND a.revision=:revision AND a.content_digest=:digest
  AND a.answer_no=:answer_seen AND (a.assignee=:actor OR m.role='owner')
  AND NOT EXISTS (
    SELECT 1 FROM ask_link l JOIN ask b ON (b.p,b.ask_id)=(l.p,l.ask_id)
    WHERE l.p=a.p AND l.peer_id=a.ask_id AND l.relation='blocks'
      AND b.state NOT IN ('answered','done','withdrawn'));
```

For a question about a repository's work, the same transaction also checks the
person's right to decide on that repository. A task's "done" is tested the same
way, on its states.

Titles of issues and pull requests are read apart, under the viewer's
repository rights.

**In the Inbox,** topics are a section with its own cursor. Today's paged views
store whole items in the database while somebody reads them, so a backup made
then would hold words that can no longer be erased. A topic's page stores only
identifiers. Each next page checks the audience again and then reads the words.

**A page version** is visible to the owner and to members from `from_version`
on, or when a question of the topic cites exactly that version. Somebody who is
only *Asked* sees a version only when a question now addressed to them cites it,
in its current wording or the one they answered. Previews, manifests, file reads
and links to a version all make this one test.

**What a token may use** needs no new table. The token's row in `credential`
holds its terms in one field, `forAgent`: the right to create topics and a mark
for each topic that the person named for it. A token that has the field is one
for an agent. Without it the token is a program's and reaches no topic, and
neither does one whose field holds a term that this version does not know: it
may be a limit. A refresh copies the field to the new row, whose `predecessor`
names the token it replaced. The first `topic-event` of a topic holds a mark of
the token that created it. A mark is a digest of the topic and the token under a
key that the Hub derives from its signing key. The token's plain identifier in
the topic's event, or the topic's in the token's row, would lead from the topic
to a person in the permanent log. The Hub makes the marks again for a token and
for those it replaced, and compares. A topic is open to a token when the person
named it for this token or for one it replaced, directly or through others, or
when one of these created it. A row that holds a plain identifier in place of a
mark opens nothing. Each request also tests that the token is live and that its
person still has access to the topic. All of these rows are in the recovery log,
so a restore gives the same answer, also for a revoked token.

When a token ends, its topics are closed to every agent until the person names
them for another token. Their page offers them the topics they own, by title
(`topic.own`). It is the only read that lists topics for a person rather than for
a token, and no token gets it.

**A read looks twice.** The words come from the recovery log, and waiting for
them takes time. In that time a topic can get another owner, be frozen or lose
its person, and the token can end. So each read asks again once it has the
words: whether the person still has a number, owns the topic, and reaches it
with this token, and then whether the token or session is live. One topic is then
answered like one that does not exist, and a list leaves it out. A person's
answers and own words are read by an agent in the same way, and so are the cards
on the person's own page. A wait for answers is held without words, and it asks
once more right before its reply, also whether the session still leads.

A list reads only as many rows as it needs. *Find* reads at most 100 titles at
one look and shows at most 20 topics. When there is more, it gives a mark, the
time of the last change and the ID of the last topic that it looked at, and the
next call goes on after that. The mark names no topic that the caller cannot
open. When every topic of a look closes meanwhile and there is more, the Hub
looks again, up to three looks in one call. After the third it shows no topic
and says that there is more. *Find* then gives back the mark of the call, or, if
it had none, one that names no topic and stands before the first. A topic that
changes between two calls moves to the front, before the mark.

**A new signing key ends every mark.** No token then opens a topic, neither one
it created nor one that was named for it, until the person makes a new token and
names the topic. A receipt is found by a mark too, so a request that is sent
again after the change counts as a new one: a repeated *create* makes a second
topic. Before you change the key, let every session finish the write it is in.

**What a write leaves.** Each one adds a `topic-event`, whose revision is the
topic's `seq` and the cursor of a session. Its receipt in `replay` stands under
the person's random number, and the request's own key and content only as marks
under a key of the Hub, because an agent may put words into both. A lead's key
follows from the topic, the term and the request, so a repeated request gets the
same key and `topic_lead` holds only its digest. A question or journal entry has
a text of its own, `topic-text:<sequence>.<place>.<random>`, with the sequence of
its log entry, which is never given twice. Each text holds random bytes, so its
digest says nothing about short words.

**A new kind of entry.** After somebody goes back a release, a topic can hold an
entry of a kind that this Hub does not know. It leaves the entry out and says so.
It cannot know what the entry changed, so the topic takes no answer until the
newer Hub is back. The change that brings a new kind therefore decides one thing:

- **Write `"open":"stored"` into the entry** when all that it changes of what is
  open, and of what an answer does there, stands in rows that the releases one can
  go back to read and act on. The same write stores them. The topic then goes on
  taking answers there.
- **Leave the mark out otherwise:** for a state, link or field that those releases
  do not act on, for a text in a form that they cannot read, and for an effect
  that only the newer Hub carries out when somebody answers. In doubt, leave it
  out. Every other value counts as no mark.
- **A known kind keeps its meaning.** An older Hub takes answers beside it, so a
  new meaning is a new kind.

What this says of the kinds that let questions wait for and replace each other:

| Change to a question | Mark | Why |
| --- | --- | --- |
| New wording | Yes | `ask.revision`, its digest and a row in `ask_revision`. An answer to the old wording is refused by them. The new text has to keep its form. |
| Withdrawn | Yes | `ask.state`. What waited for it is free by the same row. The reason stands only in the entry, so an older Hub does not show it. |
| Replaced | Yes, if one write also stores the successor and moves every *blocks* link, in both directions | A replaced question frees nothing, so a link that is left behind would hold another question for good. |
| *blocks* added later | Yes | `ask_link`, which every answer checks |
| *replaces* added | Yes | `ask_link`. It is only shown; what it changes is in the states. |
| *affects* added | No | An older Hub stores the answer and does nothing about what it affects. |

The right is a field of the token and no capability. A capability counts for
repositories, a person's grant would have to hold it, and an earlier dashboard
refuses a greeting with one it does not know. A token always holds at least one
capability besides, so none is for topics alone: an earlier dashboard refuses a
whole list in which one token has no capability.

## Existing data

No table is rebuilt and nothing is written twice. `event_record`, `replay` and
`applied_purge` only get new rows.

- **`inbox.post` with kind `question`.** The Hub refuses new ones and names the
  new operation. One sent again with a known key still gets its receipt. Old
  ones stay readable until they expire after 14 days.
- **Questions from ADR-0036** stay as they are. Their words are in the permanent
  log, which new code must not copy.
- **Notebooks** are not converted.

## Steps

| Release | Brings | Way back |
| --- | --- | --- |
| 1 | Step 14, recording and readers; the shelf folder and its backup follow before release 3. No writer. | On SQLite the empty tables are dropped, as [the way back](../packages/hub/src/program/schema-return.ts) does for earlier steps. |
| 2 | Writers for topics, questions, answers and the lead. `inbox.post` refuses questions. | To 1, which can replay these rows |
| 3 | Writers for the shelf | To the pre-release-3 build that carries the shelf folder and its backup, which keeps and backs up the files |
| 4 | Automatic updates, then sharing and comments | To 3 |
| 5 | Pauses, behind the switch | To 4; the pause rows and totals are deleted. |

- **The first topic or shelf write is a point of no return** to schema 13, also
  after everything was deleted again. `topics_used` records it, because empty
  tables do not prove that the log holds nothing.
- **PostgreSQL goes forward only,** as today, until a way back is tested.
- An older Hub refuses a newer database, and refuses log entries for tables it
  does not know. That is why release 1 comes first.
- Step 14 creates new tables and indexes, and its statements touch no existing
  row. On a 400,000-row database, the step held its locks for 2 to 9 ms on
  SQLite and 189 to 214 ms on PostgreSQL 18, and start verification (which
  checks whole-number columns of the existing tables on PostgreSQL) took about
  39 ms on SQLite and 227 ms on PostgreSQL 18.
- **A task is always `ordinary`.** Its "done" is a row of `ask_answer` with
  `option_id='done'` and `outcome='on-word'`. When the leading session opens the
  task again, the row stays, its `outcome` becomes `not-done`, and `checked_ms`
  holds the time. A task needs no schema step.
- **Open for release 2's writers and first routes:** the writer must refuse any
  link by which an ordinary answer would close a protected question, and the
  storage readers
  hand up raw `person:<32-hex>` numbers in their rows (`assignee`, `owner`,
  `keptBy`), which the first route must take out before replying.

## Growth

Estimates for a year, from the measured week and made-up rows:

| | One busy machine | A team of ten |
| --- | --- | --- |
| Questions and tasks | 15,200 | 152,000 |
| Database with indexes | 84 MB | 840 MB |
| Recovery log | 180 MB | 1.8 GB |
| Words | 50 MB | 500 MB |
| Shelf, steady at 30 days | 1.5 to 2.2 GB | 15 to 22 GB |
| Shelf, cited and kept | 0.2 to 6.4 GB | 2 to 64 GB |

The last range is wide because it depends on which pages people cite: the
median page is 52 kB and the mean is over a megabyte.

**Goes:** uncited versions after 30 days, pauses 28 days after they are added
up, weekly totals after 400 days. **Stays while the topic lives:** answers, the
exact words that were answered, and the page versions they cite.

**Files** lie in `<databasePath>.shelf/`. A row names the manifest, and the
manifest names the files. A file is on disk before its row is committed, and a
row ends before its file goes. A daily pass compares the two. A file that
nothing names goes after 48 hours.

**A missing file** is asked for from the machine that made it, in the reply to
that machine's next call, over the channel it already signs in on. The Hub opens
no connection to it. It takes the file only with the expected digest, checks the
ban list again before it serves it, and takes an interrupted upload from the
start. After seven days without it, the file is shown as lost.

**A backup** copies the database first and the files after it. It holds on to
the files its copy names, so the daily pass cannot remove one meanwhile. It
checks the set before it counts as done, and starts again when a file was banned
in between. The Hub's own backup covers SQLite only. For PostgreSQL the guide
has to say how the operator copies the database and the shelf folder in that
order.

## Erasing

| Act | Database | Recovery log | Older backups |
| --- | --- | --- | --- |
| Delete a topic | Hidden at once, then its rows go | Words go. Identifiers, times and option keys stay. | Their rows hold no words, and a restore removes them again. A page stays its owner's and goes when nothing keeps or cites it. |
| Remove a member | The row goes. Questions asked of them return to the owner. | Stays | A restore removes the right again. |
| Erase a person | Their name, their words and their pages go. Their number stays with the choice. | The number stays | Rows hold no words, and the erasure is applied again at the restore. **Copies of the shelf folder still hold page bytes.** |
| A page with a secret | The file is banned at once in `shelf_banned`, for every version and picture that holds it. Then its bytes go. | The digest stays | **Copies of the shelf folder still hold the bytes.** A restore applies the ban before it serves a page. The operator has to delete the copies. |

**Erasing a person** removes, in one recorded act that a restore applies again:
the evidence objects they wrote (wordings their sessions asked, words with their
answers, comments, reported messages); the `recovery_evidence` joining entry (`topic-person:<num>`, revision 1,
purged via `purge_marker` and `applied_purge` so `<num>` stays with past
choices, leads to nobody, and is never given to another person); their shelf items, with every version and picture, so a file goes once no
other version names it; and their rows in the companion file (`later`, `seen`,
`entry_text`, `own_pause_week`, `chat_message`). A citation of an erased page
says that the evidence was erased. Their name in other people's words is found
by search and listed, not removed by itself. The operator has to delete older
copies of the shelf folder.

## Pauses

`pause` has no column for a person. While the switch is off, no row is written.

A wait is over when `ended` is set and each of its `pause_hold` rows has its
`to_ms`. One that is not over after 28 days ends for the measure as `expired`,
and its open rows are closed then. The question stays open.

A week is added up once it is over, also for waits that are not: the job counts
the part of each wait that lies inside the week. A wait that goes on keeps
`entry`, its `pause_hold` rows and its exact times, so the next week can be
counted. For each wait that was over by the end of the week, `entry` becomes
empty, its `pause_hold` rows go and its times are rounded to the hour. The row
goes 28 days after that. The job writes the week's totals and removes all this
in one transaction.

It never adds up a week twice. The `pause_week` row for the whole topic marks
the week as done: the job skips a week that has one, and inserts it as a new
row, never over an old one. A second run that overlaps the first fails on the
primary key and changes nothing. Weeks are added up oldest first, so no wait is
cut loose before each week it lies in is counted.

A weekly job writes one `pause_week` row for each kind of question in a topic,
and one for that topic as a whole, with counts, held-up time and a spread for
each part. The row for the whole counts overlapping waits once, so the kinds can
add up to more. There is no row over several topics.

To know whether three people answered, `pause_answerers` holds at most three
keyed marks for each group and week. They go when the week is added up. Below
three, the job stores only Jig's own parts and "few". When any kind in a topic's
week is below three, it writes no row for any kind of that week, only the row
for the whole, so no subtraction gives the rare one.

The totals are in no backup, so a Hub that is restored starts them again.
Turning the switch off, or deleting the topic, erases them.

A person's own figures come from `ask` and `ask_answer`. `own_pause_week` keeps
them longer than 28 days, only for a person who turned that on.

**What this cannot prevent.** The history has to say who decided and when.
Whoever can open the database file can subtract two times. The Hub shows other
members the day of an ordinary answer, and the exact time only of a signed-in
act.

## Without a Hub

Each line of `events.jsonl` has the same field names as the columns above, and a
version. Words are files named by their digest, with their random bytes. Joining
a Hub sends the lines in order through the Hub's own writers, each under a fixed
key, with its receipt in the same write. A repeat after a break returns those
receipts. Lines that differ from what the Hub took before are refused. The Hub
starts a new term, whatever the file says about who leads.
