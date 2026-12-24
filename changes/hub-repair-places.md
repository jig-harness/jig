### Fixed

- A taken-over pull request holds one of the three repair places while an
  attempt or its head checks run, or while a machine with a current grant and
  recent feed contact can serve its due round. A wait, including one for a
  required check that has yet to appear, holds a place only with such a machine
  and while both the wait and its last read are under an hour old. When the
  limit blocks an automatic takeover, the log names the holders once per change
  and Work explains why each holds its place.
