### Fixed

- A dashboard can stay open through a release outage, return to Live on its old build, and reload once the worker serving it confirms the build named by the hub. A slow installation can still take over after the last check. Writing and open dialogs keep their page.
- When the front trails the hub, the dashboard checks again after 15 seconds, one minute, and five minutes. A later return to Live starts a short new series after those checks end. If the front catches up after the last check and the feed stays Live, reopen the dashboard.
- When the hub and front both switch workers off, an idle dashboard removes the registration and clears its saved files, then a cached page reloads from the network.
