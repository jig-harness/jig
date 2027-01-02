---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- Dashboard [Web Push](../GLOSSARY.md#web-push) settings, service worker notification handlers, and ready-to-merge badge counts in Relay: adds a per-device switch in Account with the four plain-word event kinds (*A decision waits for you*, *Ready to merge*, *A follow-up failed*, *A result waits for approval*), shown only when the Hub can send (an older Hub, or one without a [VAPID](../GLOSSARY.md#vapid-voluntary-application-server-identification) key, shows nothing); handles `push` payloads and read-only same-origin `notificationclick` navigation in `/sw.js`; and shows the ready-to-merge count on the page title and app icon (where supported), staying aligned across open windows and clearing cleanly at zero ([design](../design/hub-mobile.md)). Behind a trusted front, a device's notices stop when the person has not opened the dashboard on it for 7 days (`"pushFrontTermDays"` in the Hub configuration, 1 to 30; remove it before going back to a release that does not know it), and the settings say so. **Sign out** in the dashboard ends the device's notices in the browser and at the Hub, then names the access gateway as the last step. If access ends only at the gateway, a notice with fixed text and no titles or repository content can still arrive until that term has passed; revoking the viewer at the Hub stops notices at once. The switch shows Off when the browser blocks notifications or has dropped its subscription, also when the person comes back to the page after changing that. A clock set back stretches a term to at most twice its length. `hub.sqlite` does not change; `<databasePath>.push` gains one column that the previous release ignores.
