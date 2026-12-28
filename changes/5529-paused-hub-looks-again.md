### Fixed

- **One failed read of the disk no longer keeps a paused Hub paused, and no longer
  makes a start or `backup` call the database damaged without a caution
  (jig#5529).** SQLite reports most such reads exactly like a damaged file. A
  paused Hub that met one in its recovery log or the copy stayed paused until a
  person restarted it. It now looks again, up to three times, and writes nothing
  until it has read both files whole. Real damage, a replaced file and a log
  behind its copy still keep it paused. A start or `backup` that met one in the
  Hub's own database now first says to check the disk and run the command once
  more, before it names `restore`, a backup or the steps for a damaged database.
  The codes and what is refused stay as they are. **Consumer action:** none.
