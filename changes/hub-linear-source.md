### Added

- Hosted Hub read-only Linear issue listing and pickup offers alongside GitHub: `sources.linear` now supports optional `webhookSecretFiles` (omitted for polling-only installations with a read-only personal API key or OAuth app token file), scheduled cursor-paged open-issue listing per team under `sources.linear.callsPerHour`, `sources.linear.pickupLabel`, and `sources.linear.teamRepositories` (mapping Linear teams to configured GitHub repositories for Work visibility and automatic offers with priority, open workflow states, blockers, and `jig:hold` rules).
- Governed Linear transport rate-limit handling honours `x-ratelimit-complexity-remaining`, `x-ratelimit-complexity-reset`, and `x-complexity` headers alongside request-window headers when holding a spent pass.
