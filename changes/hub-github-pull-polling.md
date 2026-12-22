### Fixed

- The hosted Hub reads pulls waiting for repair before background reads in
  the same pass. A background quota wait leaves reserved reads eligible.
- The hosted Hub polls quiet drafts and pulls waiting for review less often.
  A pull or check delivery makes the pull due immediately. If a delivery or
  comparison change overtakes a shared read, the Hub reads that pull again in
  the same pass. A background quota wait leaves reserved reads eligible.
- When a shared GitHub query hits a server fault or a resource limit, the
  Hub can read the affected pulls individually. A pull whose answer is
  incomplete or refused waits before its next poll while its neighbors
  continue; a server fault on an individual query opens the shared outage
  hold.
