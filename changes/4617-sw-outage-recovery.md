### Fixed

- A cached dashboard opened while the Hub is unavailable during a release outage now learns the Hub's served dashboard build (or worker off-switch) from `viewer.hello`, checks `/sw.js` when the feed returns to Live, and adopts it without interrupting open dialogs or unsaved input, reloading twice in a row, looping on a flapping Hub, or fetching `/sw.js` on short feed hiccups.
- During a staggered release where the Hub names a new build or worker off-switch before the asset front serves it, an open dashboard now looks again at growing intervals (15 s, 1 min, 5 min) and on later returns to Live within a hard 4-look cap per named build, then stops cleanly if the front never catches up.
- When the Hub returns from an outage with service workers disabled (including two-step rollouts), an open cached dashboard now unregisters its service worker, clears Relay caches, and reloads from the network once idle.
