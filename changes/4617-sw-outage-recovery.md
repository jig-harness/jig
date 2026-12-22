### Fixed

- A cached dashboard opened while the Hub is unavailable during a release outage now learns the Hub's served dashboard build (or worker off-switch) from `viewer.hello`, checks for the update once when the feed returns to Live, and adopts it without interrupting open dialogs or unsaved input, reloading twice in a row, looping on a flapping Hub, or fetching `/sw.js` on short feed hiccups.
- When the Hub returns from an outage with service workers disabled, an open cached dashboard now unregisters its service worker, clears Relay caches, and reloads from the network once idle.
