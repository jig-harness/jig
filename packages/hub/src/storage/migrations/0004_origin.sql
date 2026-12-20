-- How often the run of one fence committed, counted by every commit, and the
-- state that a finished checkpoint last moved into the main file.
CREATE TABLE database_origin (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1),
  fence BIGINT NOT NULL CHECK (fence>0),
  commits BIGINT NOT NULL CHECK (commits>=0),
  folded_fence BIGINT NOT NULL CHECK (folded_fence>=0),
  folded_commits BIGINT NOT NULL CHECK (folded_commits>=0)
);
