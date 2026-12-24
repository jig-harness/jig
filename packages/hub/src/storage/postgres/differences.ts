// Scope: the parts of single statements that PostgreSQL needs in other words,
// where no rule of `dialect.ts` reaches. A `?` is a parameter, and white space
// is any white space.

export interface StatementDifference {
  readonly sqlite: string;
  readonly postgres: string;
}

/** The text that both walks over the lineage of a run end with. */
const trimmed = (name: string, next: string, back: string) =>
  `UNION SELECT json_extract(n.lineage,'$.${next}') FROM ${name} JOIN trimmed_evidence AS n
    ON n.p='work' AND json_extract(n.lineage,'$.${back}')=${name}.run
    WHERE json_extract(n.lineage,'$.${next}') IS NOT NULL)`;

/** PostgreSQL lets a recursive query name itself once. */
const once = (
  name: string,
  next: string,
  back: string,
  found: string,
  by: string,
) => `UNION SELECT next.run FROM ${name} CROSS JOIN LATERAL (
    SELECT o.${found} AS run FROM observation AS o
      WHERE o.p='work' AND o.${by}=${name}.run AND o.${found} IS NOT NULL
    UNION ALL SELECT CAST(json_extract(n.lineage,'$.${next}') AS TEXT) FROM trimmed_evidence AS n
      WHERE n.p='work' AND json_extract(n.lineage,'$.${back}')=${name}.run
        AND json_extract(n.lineage,'$.${next}') IS NOT NULL) AS next)`;

const above = once("above", "parent", "run", "parent_id", "run_id");
const below = once("below", "run", "parent", "run_id", "parent_id");

export const DIFFERENCES: readonly StatementDifference[] = [
  {
    sqlite: `UNION SELECT o.parent_id FROM above JOIN observation AS o ON o.p='work' AND o.run_id=above.run
      WHERE o.parent_id IS NOT NULL ${trimmed("above", "parent", "run")}`,
    postgres: above,
  },
  {
    sqlite: `UNION SELECT o.run_id FROM below JOIN observation AS o ON o.p='work' AND o.parent_id=below.run
      WHERE o.run_id IS NOT NULL ${trimmed("below", "run", "parent")}`,
    postgres: below,
  },
  {
    sqlite: `UNION SELECT o.run_id FROM below JOIN observation AS o ON o.parent_id=below.run
      WHERE o.p='work' AND o.run_id IS NOT NULL ${trimmed("below", "run", "parent")}`,
    postgres: below,
  },
  // An update after a conflict can mean the old row or the new one.
  {
    sqlite: "SET through_rev=max(through_rev,",
    postgres: "SET through_rev=max(applied_purge.through_rev,",
  },
  {
    sqlite: "config_rev=config_rev+1,profile=excluded.profile",
    postgres: "config_rev=host_profile.config_rev+1,profile=excluded.profile",
  },
  // A condition can't use a name that the same SELECT gives.
  {
    sqlite: "e.effect_kind='launch' AND started>=?",
    postgres:
      "e.effect_kind='launch' AND json_extract(e.evidence,'$.startedAtMs')>=?",
  },
  // The parts of a union have one type.
  {
    sqlite: "UNION ALL SELECT min(at) FROM (",
    postgres: "UNION ALL SELECT CAST(min(at) AS INTEGER) FROM (",
  },
  {
    sqlite:
      "SELECT json_extract(body,'$.sourceRevision') FROM event_record WHERE",
    postgres:
      "SELECT CAST(json_extract(body,'$.sourceRevision') AS INTEGER) FROM event_record WHERE",
  },
  {
    sqlite:
      "SELECT DISTINCT CAST(json_extract(entity,'$[1]') AS TEXT) AS number",
    postgres:
      "SELECT DISTINCT to_jsonb(CAST(json_extract(entity,'$[1]') AS TEXT)) AS number",
  },
  {
    sqlite: "SELECT CAST(pr_number AS TEXT) AS number",
    postgres: "SELECT to_jsonb(CAST(pr_number AS TEXT)) AS number",
  },
  {
    sqlite:
      "SELECT s.p,s.forge,s.repo,CAST(json_extract(t.entity,'$[1]') AS TEXT)",
    postgres:
      "SELECT s.p,s.forge,s.repo,to_jsonb(CAST(json_extract(t.entity,'$[1]') AS TEXT))",
  },
  {
    sqlite:
      "SELECT NULL,'',0,json_extract(value,'$[0]'),json_extract(value,'$[1]'),'',''",
    postgres:
      "SELECT NULL,'',0,CAST(json_extract(value,'$[0]') AS TEXT),CAST(json_extract(value,'$[1]') AS TEXT),'',''",
  },
  {
    sqlite: "SELECT NULL AS p,? AS forge,? AS repo",
    postgres: "SELECT NULL AS p,to_jsonb(?) AS forge,to_jsonb(?) AS repo",
  },
  {
    sqlite:
      "UNION ALL SELECT o.work_id, EXISTS (SELECT 1 FROM attempt a WHERE a.p=o.p AND a.work_id=o.work_id),1",
    postgres:
      "UNION ALL SELECT o.work_id, CAST(EXISTS (SELECT 1 FROM attempt a WHERE a.p=o.p AND a.work_id=o.work_id) AS INTEGER),1",
  },
  {
    sqlite: "THEN json_extract(substr(n.part,6),'$[1]') END AS repo",
    postgres:
      "THEN CAST(json_extract(substr(n.part,6),'$[1]') AS TEXT) END AS repo",
  },
  {
    sqlite: "SELECT e.work_id AS id,'issue' AS kind,",
    postgres: "SELECT to_jsonb(e.work_id) AS id,to_jsonb('issue') AS kind,",
  },
  {
    sqlite: "SELECT t.requested_id,t.issue,NULL,",
    postgres: "SELECT t.requested_id,CAST(t.issue AS TEXT),NULL,",
  },
  {
    sqlite: "THEN n.part END AS qualified",
    postgres: "THEN CAST(n.part AS TEXT) END AS qualified",
  },
  // A column gives a value from a document its own type.
  {
    sqlite:
      "SELECT 'work',?,json_extract(value,'$.sort'), json_extract(value,'$.workId'),json_extract(value,'$.body')",
    postgres:
      "SELECT 'work',?,CAST(json_extract(value,'$.sort') AS TEXT),CAST(json_extract(value,'$.workId') AS TEXT),CAST(json_extract(value,'$.body') AS TEXT)",
  },
  { sqlite: "LIMIT -1 OFFSET", postgres: "OFFSET" },
  {
    sqlite: "ELSE 0 END AS same_content",
    postgres: "ELSE FALSE END AS same_content",
  },
  {
    sqlite: "AS page ORDER BY page.item",
    postgres: "AS page ON TRUE ORDER BY page.item",
  },
  {
    sqlite: "head NOT GLOB '*[^0-9a-f]*'",
    postgres: "NOT regexp_like(CAST(head AS TEXT),'[^0-9a-f]')",
  },
  // Read each document once. PostgreSQL would do so for each of its parts.
  {
    sqlite: `json_extract(o.details,'$.observation.headSha') AS head,
            json_extract(o.details,'$.observation.state') AS state,
            json_extract(o.details,'$.observation.closedAtMs') AS closed_ms`,
    postgres: `hub_text(o.body,'$.observation.headSha') AS head,
            hub_text(o.body,'$.observation.state') AS state,
            json_extract(o.body,'$.observation.closedAtMs') AS closed_ms`,
  },
  {
    sqlite: `CROSS JOIN observation AS o ON o.p=k.p AND o.binding=k.item
          WHERE +o.source='forge' AND json_extract(o.details,'$.trust')='trusted')`,
    postgres: `CROSS JOIN LATERAL (SELECT p,binding,observed_ms,revision,event_id,hub_document(details) AS body
            FROM observation WHERE p=k.p AND binding=k.item AND source='forge' OFFSET 0) AS o
          WHERE json_extract(o.body,'$.trust')='trusted' OFFSET 0)`,
  },
];
