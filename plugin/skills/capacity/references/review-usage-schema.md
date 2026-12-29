# The review-usage export (`jig-review-usage`, version 1)

An AI reviewer that runs outside the dispatcher (a review bot, a review
service a team hosts) has its own tokens, models and tiers, which
`jig dispatch capacity` cannot see in any session file. To have them
counted as the `ai-review` stage, the reviewer writes a **review-usage
export**: a SQLite file in the schema below, which Jig defines and reads
read-only, given with `--ai-review-db <path>` (repeat it for several
reviewers). Jig reads no reviewer's own database; the reviewer's author
writes the export, from whatever the reviewer keeps.

## Contents

- [Tables](#tables)
- [Rows](#rows)
- [What Jig does with it](#what-jig-does-with-it)
- [Versions](#versions)

## Tables

```sql
CREATE TABLE jig_review_usage_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE jig_review_usage (
  review_id TEXT NOT NULL,
  reviewed_at TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('base', 'high_risk')),
  model TEXT NOT NULL,
  uncached INTEGER NOT NULL CHECK (uncached >= 0),
  cache_write INTEGER NOT NULL CHECK (cache_write >= 0),
  cache_read INTEGER NOT NULL CHECK (cache_read >= 0),
  output INTEGER NOT NULL CHECK (output >= 0),
  reasoning INTEGER NOT NULL CHECK (reasoning >= 0),
  PRIMARY KEY (review_id, model)
);
CREATE INDEX jig_review_usage_at ON jig_review_usage (reviewed_at);
```

`jig_review_usage_meta` holds these rows, `source` optional:

| `key` | `value` |
| --- | --- |
| `schema` | `jig-review-usage`, exactly |
| `version` | `1` |
| `source` | the name the report gives this reviewer: letters, digits and `._:-`, up to 64, no `@`; without it, or with another shape, the report says `review-1`, `review-2`, … in the order given |

## Rows

One row per model a review used:

- `review_id`: the review's stable id, the same in every row of that review
  and never reused (letters, digits and `._:/#-`, up to 128, starting with a
  letter or digit). A review that called several models writes one row per
  model; it counts as one review.
- `reviewed_at`: when the review ran, ISO 8601 in UTC
  (`2026-11-30T12:00:00.000Z`).
- `tier`: `base` for a routine review, `high_risk` for a review the reviewer
  ran deeper because of what the change touched.
- `model`: the model identifier as its vendor writes it.
- The token counts, by what they bill as: `uncached` input no prompt cache
  served or stored, `cache_write` input written to the cache, `cache_read`
  input read back from it, `output` without reasoning, and `reasoning`
  (thinking) tokens. A vendor that counts reasoning inside its output has it
  taken out of `output`, so together they are every token billed.

Write nothing else into the export: no prompt, diff, comment or credential.
Jig reads only these columns.

## What Jig does with it

The rows whose `reviewed_at` falls in the report's window become the
`ai-review` stage, one entry per tier, with each review counted once; the
reviews per pickup become the report's `reviewPerPickup`, and the
simulator scales them with development throughput. A review is read as one:
every row of it carries the same `reviewed_at` and `tier`. A review whose
rows disagree, or with a row whose values do not have this shape (a
`reviewed_at` that does not read as a time among them), is left out whole
and its rows counted (`rowsLeftOut`). A model identifier without a model
identifier's shape, of no known family, or shaped like a credential, is
reported as `unrecognised`. The same export file given twice is read once.

A file that does not open, has no `jig_review_usage_meta` and
`jig_review_usage` tables with these columns, has no `schema` row, or names
another `version` is refused, and the command exits 1 with a message that
names the path.

## Versions

A change to this schema that a reader of version 1 would misread is a new
version, and the reader names the version it reads in its refusal. Adding
a table or a meta row is not a change to version 1.
