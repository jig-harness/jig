### Fixed

- A pull request that the Hub took over holds one of the three repair places
  only while work on it can come by itself: an attempt runs, the checks of its
  head still run, a round is due and a connected host's grant names its
  repository, or it waits and both the wait and its last read are less than an
  hour old so that the next read may show a due round. A taken-over pull request
  in a repository that no host's grant names, and one whose wait or last read is
  over an hour old, no longer holds a place, so it no longer stops the Hub from
  taking over other listed authors' pull requests. When the limit blocks a due pull request, the log says
  `hub.pull-not-taken-over` with code `repair-full` once per change and names
  the holders, and Work says why each holder holds its place.
