### Added

- `dispatch hub.json <owner>/<repository>#<number>` on the hosted Hub's server
  reads one GitHub issue and offers it to the enrolled host, or names the reason
  why not. The host finds the offer in its feed, also after the Hub restarts.
  The existing plugin remains the production dispatcher.
