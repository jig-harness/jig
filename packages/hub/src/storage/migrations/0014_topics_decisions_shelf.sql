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
