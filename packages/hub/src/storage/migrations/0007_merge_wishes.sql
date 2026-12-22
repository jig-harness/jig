-- One current or most recent instruction for a pull in the work partition.
CREATE TABLE merge_wish (
  p TEXT NOT NULL CHECK(p='work'),
  pull_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  body TEXT NOT NULL CHECK(json_valid(body)),
  PRIMARY KEY(p,pull_id),
  UNIQUE(p,request_id),
  FOREIGN KEY(p) REFERENCES partition_head(p)
);
