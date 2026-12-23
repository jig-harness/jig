### Fixed

- A pull request that the Hub took over holds one of the three repair places
  only while work on it can come by itself: an attempt runs, a check of its
  head still runs, a round is due and a connected host's grant names its
  repository, or it waits and both the wait and its last read are less than an
  hour old so that the next read may show a due round. A required check that
  has not appeared counts as such a wait. A due round or a wait in a repository
  that no host's grant names, and a wait whose age or last read is over an
  hour, no longer holds a place, so it no longer stops the Hub from taking over
  other listed authors' pull requests. When the limit blocks a due pull
  request, the log says `hub.pull-not-taken-over` with code `repair-full` once
  per change and names the holders, and Work says why each holder holds its
  place.
