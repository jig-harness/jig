# Mobile access and notifications for the hosted Hub

**What problem this solves.** A person away from their computer needs to open
the hosted Hub from their phone's home screen, receive alerts when a pull
request parks or becomes ready to merge, and act without switching to a
separate mobile codebase or fighting version skew across self-hosted hubs.
Building a second native interface or bundling the dashboard into an app-store
binary splits maintenance, breaks same-origin browser security guarantees, and
forces every self-hosted Hub through a central push relay.

This design extends [the hosted hub](hosted-hub.md),
[application boundaries](hub-application.md),
[interfaces and integrations](hub-interfaces.md) and
[enterprise hub authentication](hub-enterprise-auth.md).

## What is built vs designed

| Capability | Status on `hub-1.0` | Where it lives |
| --- | --- | --- |
| Installable [Progressive Web App (PWA)](../GLOSSARY.md#progressive-web-app-pwa) shell ([web app manifest](../GLOSSARY.md#web-app-manifest), PNG icons 192/512/maskable and 180 Apple touch icon, standalone metadata, four-edge safe-area insets) | **Built** | `packages/app/src/{relay.html,manifest.webmanifest,styles.css,account.css,apple-touch-icon.png,icon-192.png,icon-512.png,icon-maskable-512.png}` |
| Cache-safe [service worker](../GLOSSARY.md#service-worker) (`/sw.js`), server-side permanent kill switch (`"serviceWorker": false`), offline navigation fallback, and cache purge on scope change or revocation | **Built** | `packages/app/src/{sw-policy.ts,sw.ts,sw-register.ts,relay.ts}`, `tools/packages/build-package.ts`, `packages/hub/src/{program/artifacts.ts,program/config.ts,server/relay.ts}`, `packages/front/src/front.ts` |
| Private-network sign-in through the trusted front (`authMode: "front"`) and browser-local GitHub credentials ([ADR-0019](../docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md), [ADR-0023](../docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md)) | **Built** | `packages/front/src/{front.ts,github-sign-in.ts}`, `packages/app/src/{credential-vault.ts,credentials-view.ts,github-sign-in.ts}` |
| [Web Push](../GLOSSARY.md#web-push) notifications (Hub: per-hub [VAPID](../GLOSSARY.md#vapid-voluntary-application-server-identification) key, device subscriptions, `push.*` operations, governed delivery; Dashboard: settings switch, worker `push`/`notificationclick`, ready-to-merge badge) | **Built** | `packages/protocol/src/web-push.ts`, `packages/hub/src/{push/*,viewer/push-handlers.ts,program/push-cli.ts,server/routes.ts}`, `packages/app/src/{push-settings.ts,ready-badge.ts,sw.ts,sw-policy.ts,protocol.ts,live-viewer.ts,relay.ts}` (tracked in [#4205](https://github.com/jig-harness/jig/issues/4205)) |
| Company sign-in through the front (`authMode: "both"`, [OIDC](../GLOSSARY.md#oidc), `__Host-jig_session` cookies) | **Built** | `packages/front/src/company-sign-in.ts`, `packages/app/src/company-sign-in.ts`, `packages/hub/src/identity/` |
| GitHub OAuth sign-in, and a dashboard reached without the front | **Not built (design only)** | Specified in [hub-enterprise-auth.md](hub-enterprise-auth.md) |
| Post-1.0 thin hosted-URL native shell | **Not built (deferred past Hub 1.0)** | Extension path below |

## How it works

### One codebase, served by the Hub

Hub 1.0 delivers mobile access as an installable PWA served directly from the
Hub's verified `packages/app` build, with Web Push specified as the notification
layer. No second UI codebase, no mobile app server and no app-store binary are
required for Hub 1.0.

| Requirement | How the Hub-served PWA satisfies it |
| --- | --- |
| Single dashboard codebase | `packages/app` is plain TypeScript and CSS (no React, Base UI, Tailwind CSS or TanStack Router/Query/Table/Virtual), built by `tools/packages/build-package.ts` into a digested, flat artifact loaded by `packages/hub/src/program/artifacts.ts`. The same responsive views serve desktop and phone widths. (The earlier [Relay prototype](prototypes/relay-dashboard/README.md) remains design reference only.) |
| Same-origin authentication and [CSRF](../GLOSSARY.md#csrf) | Runs on `dashboardOrigin`, preserving exact `Origin` matching and `X-Jig-Csrf` synchronizer tokens on every state-changing `POST /feed/*`. Today (`authMode: "front"`), `packages/front` verifies the caller on the private network (via Tailscale Serve's `Tailscale-User-Login` header over a private Unix socket, or Tailscale peer lookup under an owner's own HTTPS domain) and forwards `X-Jig-Front-Secret` and `X-Jig-Viewer` to the Hub's loopback `feed` listener ([packages/front/README.md](../packages/front/README.md)). With `authMode: "both"`, the front also passes a person's `__Host-jig_session` cookie and the OIDC redirects to the `auth` listener, without its own identity ([listener matrix](hub-protocol/README.md#four-listener-topology)). |
| Browser-local GitHub credentials | Personal GitHub credentials live only in the browser's `CredentialVault` (`localStorage`, optionally encrypted under [ADR-0023](../docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md) local unlock) and go straight to `https://api.github.com`. On desktop, `packages/front` can optionally proxy the GitHub App device flow (`/github/app`, `/github/device/code`, `/github/access-token`) while keeping no tokens; on phones, ADR-0023 keeps merge-capable credentials off the device, so phones use a pasted fine-grained token without repository contents access ([ADR-0019 v1.4](../docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md#2026-12-21--sign-in-through-the-hubs-github-app-v14)). Neither the Hub nor any host holds the viewer's personal GitHub token. |
| One dashboard build per page | Each release identifies the public files of its dashboard. A return from the device opens a complete installed build while the browser checks for an update. |
| Self-hosted notifications without a central relay | Designed below: each Hub generates its own [VAPID (Voluntary Application Server Identification)](../GLOSSARY.md#vapid-voluntary-application-server-identification) key pair and delivers Web Push directly to browser push services (Apple, Google, Mozilla). |
| Per-instance isolation | Each Hub origin installs as its own home-screen icon and browser storage scope, matching the Hub's prohibition against cross-instance session reuse ([hub-interfaces.md](hub-interfaces.md#who-can-do-what)). |

### Installable shell contract (built)

`tools/packages/build-package.ts` emits a flat, digested `packages/app`
artifact (regular files only, no subdirectories) verified at Hub startup by
`packages/hub/src/program/artifacts.ts` (`loadRelay`). `packages/hub/src/server/relay.ts`
serves these files on `feed` in `authMode: "front"`, on `auth` in `hub` and on
both in `both`,
and `packages/front/src/front.ts` passes each listed path through unchanged:

- **Web app manifest (`GET /manifest.webmanifest`).** Declares `id: "/"`,
  `start_url: "/"`, `scope: "/"`, `display: "standalone"`,
  `display_override: ["standalone", "minimal-ui"]`, `categories`, theme and
  background colors, and PNG launcher icons (`/icon-192.png` `192x192` `any`,
  `/icon-512.png` `512x512` `any`, and `/icon-maskable-512.png` `512x512`
  [maskable icon](../GLOSSARY.md#maskable-icon)). `relay.html` links it with
  `crossorigin="use-credentials"` so cookie-authenticated fronts and Hub
  listeners admit the manifest request. Served with
  `Content-Type: application/manifest+json; charset=utf-8` and
  `Cache-Control: no-store`.
- **Mobile platform metadata.** `relay.html` sets
  `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">`,
  `<meta name="referrer" content="no-referrer">`,
  `<link rel="apple-touch-icon" sizes="180x180" href="./apple-touch-icon.png">`,
  `mobile-web-app-capable`, `apple-mobile-web-app-capable`,
  `apple-mobile-web-app-status-bar-style`, `apple-mobile-web-app-title`, and
  light/dark `theme-color` tags matching `styles.css`.
- **Safe-area insets.** Top bar, bottom phone navigation, main container,
  scroll margins, dialogs, profile menu, command palette and skip link apply
  four-edge `env(safe-area-inset-top)`, `env(safe-area-inset-right)`,
  `env(safe-area-inset-bottom)` and `env(safe-area-inset-left)` insets with
  `0px` fallbacks so notched and home-indicator phones never clip or cover
  controls in portrait or landscape standalone windows.
- **Content Security Policy ([CSP](../GLOSSARY.md#content-security-policy-csp)).**
  Both `relay.html` and the Hub's response header add `worker-src 'self'` and
  `manifest-src 'self'` while keeping `connect-src 'self' https://api.github.com`,
  `base-uri 'none'`, `frame-ancestors 'none'` and `object-src 'none'`.
- **Tokenless install invariant.** A URL carrying a query token (`?token=...`)
  never registers `/sw.js`, keeping query credentials out of worker scopes.

### Safe service worker boundary (built)

`packages/app/src/sw-register.ts` syncs `/sw.js`
(`{ scope: "/", updateViaCache: "none" }`) only inside a
[secure context](../GLOSSARY.md#secure-context) without a URL token. The Hub
serves `/sw.js` with `Content-Type: text/javascript; charset=utf-8`,
`Cache-Control: no-store`, `Service-Worker-Allowed: /`,
`Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, and
`Content-Security-Policy: default-src 'none'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'`.

The worker (`packages/app/src/sw-policy.ts`, `packages/app/src/sw.ts`) obeys
strict safety invariants so it can never make upgrades, security or live feeds
worse:

1. **A complete public build.** The worker fetches an explicit list of
   installed files without browser credentials and with integrity values
   computed by the build. The Hub opts those files into Cache Storage and
   the worker stores only the public response headers used to serve them.
   It stores the page last. The saved page addresses the script, stylesheet
   and other files by that build's cache name. If a necessary file is missing,
   the worker falls back to the network. The network page checks the
   integrity of its script and stylesheet as well.
2. **Viewer data stays in the page.** The worker leaves auth routes, API
   requests, feeds and writes on the network. A navigation with a query
   token bypasses the fetch handler and never registers the worker.
3. **Updates arrive on opening Relay.** A device copy opens at once. The
   browser checks for an update and activates it after the complete new
   build is present. A page opened during the update can switch to that
   build. The preceding build's files cover a navigation that was still
   loading at activation. A page that a phone kept in memory asks for an
   update when a person comes back to it after an hour, and reloads unless
   something is being written or decided there. When the device has no room
   for a new build, the worker drops the old one, so that the page comes
   from the Hub again. On `version-incompatible`, Relay purges its
   transient cache and asks the browser to check for an update.
4. **Server-side permanent kill switch.** Setting `"serviceWorker": false` in
   `hub.json` causes the Hub to answer `GET /sw.js` with
   `X-Jig-Service-Worker: off` and a tiny self-unregistering worker (no
   `fetch` handler) that calls `skipWaiting()`, deletes every `jig-relay-`
   Cache Storage bucket and calls `registration.unregister()`. New pages see
   the header and skip registration. The active worker also checks this
   header when it starts a page from the device, and takes a `404` for
   `/sw.js` (an older Hub or front) as the same answer. The switch clears Relay's
   caches, unregisters the worker and reopens the dashboard even when its
   script cannot run.
5. **Backward and forward compatibility.** The Hub and `packages/app` ship
   together as one digested release set (an older Hub binary verifies only the
   pre-PWA artifact layout, so upgrade Hub and app together). Across a browser
   tab and server skew: a newer Hub's `loadRelay` also accepts a pre-PWA app
   artifact (verified against `expectedRelayDigest`) and serves an older open
   page unchanged; conversely, a newer page talking to an older Hub (for
   example after a rollback) or behind an older `packages/front` receives `404`
   for `/sw.js`, skips worker registration silently, and keeps working
   identically.
6. **Opening without a build on the device.** A failed connection and
   a front response of `502`, `503` or `504` give different messages.
   With a worker installed, the fallback tries the navigation again
   automatically. On a first visit that reaches the front, the front
   asks the browser to retry the page after a `502` or `504`.
   Authentication refusals and redirects from the network pass through.
7. **The last list is kept apart from the worker.** The page, not the worker,
   keeps its last confirmed view in IndexedDB
   ([ADR-0016 v1.15](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-21--the-dashboard-keeps-its-last-list-on-the-device-v115)),
   checks it against the contract it was built with before showing it, and
   shows it only as of its time. An older or newer worker never reads it.
8. **Immediate purge on scope change or revocation.** The page drops the
   affected view in IndexedDB and clears transient Relay caches. The public
   build stays available so the phone can open the dashboard again.

### Web Push notifications in Hub 1.0 (built)

Web Push delivers native lock-screen alerts on Android browsers and on iOS
16.4+ for home-screen PWAs without an app-store binary or central push server.
Both the Hub server side (`push-init`, local subscription store, `push.*`
routes, and governed delivery) and the Dashboard side (Account per-device
switch with plain-word event kinds, service worker `push` and
`notificationclick` handlers, and ready-to-merge count on the page title and
app icon badge) are built.

#### Key management and storage

- Each Hub instance provisions one ECDSA P-256 VAPID key pair stored outside
  SQLite beside the Hub's signing key (`<signingKeyFile>.vapid`, mode `0600`)
  through `push-init <configuration>`. Private VAPID keys are never printed
  and never enter SQLite or enrollment backups. Web Push stays off until this
  file exists; a Hub without it starts unchanged.
- Device subscriptions, delivery deduplication markers, the incremental feed
  cursor, and ready-PR counts live in a dedicated mode-`0600` local SQLite
  store beside the Hub database (`<databasePath>.push`), outside `hub.sqlite`,
  the recovery log, and SQLite backups so restores never resurrect revoked
  devices. The seed boundary and its captured baseline live in the Hub
  database instead, as described below, so only that derived boundary
  contends with the Hub's recovery-logged writer.
  Subscriptions are keyed by `(instanceId, viewer, subscriptionId)` (unique
  per `(instanceId, viewer, endpoint)`), storing `sessionHash` (when bound to
  a browser session), `grantRevision`, `endpoint`, `p256dh`, `authSecret`,
  `eventKinds`, `createdAtMs`, `renewedAtMs`, `subscribedSerial`,
  `lastDeliveredAtMs`, `failureCount`, and `nextRetryAtMs`. A Hub that made the
  store without `renewedAtMs` gains the column at its next start, and that
  earlier Hub still runs on the store with it.
- Enforce a per-viewer cap on active subscriptions (10 devices per viewer),
  rejecting excess registrations cleanly (`budget-exhausted`, HTTP 409) and
  pruning expired endpoints.

#### Viewer operations

All Web Push endpoints mount on the Hub's viewer listener (`feed` behind a
trusted private front in `front` and `both`, and `auth` in `hub` and `both`) as
optional routes outside the frozen contract, requiring an active authenticated
human browser viewer, exact `Origin` match, and valid `X-Jig-Csrf` token:

| Operation | Route | Behavior |
| --- | --- | --- |
| `push.config` | `POST /feed/push/config` | Returns `{ enabled, vapidPublicKey, maxDevices, activeCount, subscription }` for the bound Hub instance (returning only the caller's own matching `endpoint` summary, never another viewer's), and `termDays` to a viewer behind a trusted front. From such a viewer it is also the visit that renews the device ([below](#when-a-devices-notices-end)). To a page that sends `x-jig-question-notices` it adds `questionNotices: true` and names the kind `topic-questions`; an older page never sees that kind. |
| `push.subscribe` | `POST /feed/push/subscribe` | Validates HTTPS-only port-443 endpoint URL, `p256dh` (65-byte P-256 point) / `auth` (16-byte) keys, allowed `eventKinds` (`need-parked`, `pr-ready`, `followup-failed`, `publication-waiting`, `token-renewal`, `reviewer-silent`, `topic-questions`), and egress policy with [DNS pinning](../GLOSSARY.md#dns-pinning) before upserting the device subscription bound to `(instanceId, viewer, grantRevision)`. |
| `push.unsubscribe` | `POST /feed/push/unsubscribe` | Deletes the caller's own matching subscription (by `endpoint` or `subscriptionId`) immediately and idempotently. |

Viewer revocation (`revoke hub.json viewer <viewer>`), logout
(`/auth/logout`, `/auth/logout-all`) delete the affected subscriptions
synchronously before acknowledging. So does a grant narrowing that removes all
accessible repositories, except for somebody who belongs to a topic: they keep
their devices.

#### Notices that an agent's questions wait

An agent's questions belong to a [topic](../GLOSSARY.md) and not to a repository,
so they have a kind of their own, `topic-questions`:

- **The stored question is the record.** At each pass, and at the latest every 30
  seconds, the Hub works out which open questions of the person are news for this
  device, by the same rule as the Inbox and without those they put aside. Only
  the receipt is kept, one for each call that asked (`topic-asked:<batch>`). A
  repeated call or a restart before the notice is sent therefore gives no second one.
- **One call, one notice.** It says how many of its questions still wait, as in "3
  questions wait". Calls that fall into one pass are added up. The Hub counts
  again right before it starts the request to the push service, and waits for
  nothing in between: when all are answered nothing goes out, and when some are,
  the number is the smaller one.
- **One reminder.** A question whose time passes while it waits is told once more
  (`topic-due:<question>`), and nothing is chosen for the person.
- **A reported answer is told too.** When an agent
  [reports](topics-and-decisions.md#reported-answers) what its person said in the
  chat, that person is told, as in "An agent reported 2 of your answers". One
  notice counts all that was reported since the pass before, also from several
  reports. The receipt names each answer (`topic-reported:<question>:<answer>`),
  so that reports of one moment are all told. An answer that they changed before
  the notice goes out is not counted.
- **A task is told in the same way,** by the same switch, as in "1 task waits for
  you": when it is handed over, each time the agent opens it again
  (`topic-task:<task>:<number of the last "done">`), and once when its time passes
  while it is open (`topic-task-due:<task>:<time>`). Questions and tasks of one
  pass are two notices. A press opens `/#inbox?tab=tasks`. An installed copy of
  the dashboard that does not know tasks yet calls them questions and opens its
  start page.
- **Only the person asked** is told, on the devices that chose this kind. Questions
  from before a device chose it, also in the same millisecond, or older than a
  day, are no news. When the time of such a question passes later, the reminder
  still comes.
- **Nobody gets the kind unasked.** A device that had notices before gets it only
  after its person switches it on in Account. The Inbox says so once on such a
  device, when a question waits.
- **Only a number leaves the Hub**, with whether the time has passed or the answers
  were reported. The worker makes
  the words from them, and for questions, a press opens `/#inbox?tab=decisions`. An older worker
  shows nothing.

`<databasePath>.push` holds since when a device wants these notices
(`topics_from_ms`). A release before this one ignores that column and the kind. It
ends the devices of people without a repository, as it always did, and cannot
read back the settings of a device that chose only questions.
Whoever changes a device's kinds there switches its questions off, and devices
that ended there have to be turned on again.

#### When a device's notices end

A device keeps its subscription while its person's access stands and they can read
a repository **or belong to a topic**, in whatever role
([ADR-0039](../docs/adr/ADR-0039-topic-membership-gives-access-and-only-a-person-answers.md#before-sharing-is-built)).
An archived or frozen topic counts, a deleted one does not. Whoever leaves their last
topic and reads no repository loses their devices at the next pass, and nothing is
sent before that. A revoked person loses them at once, whatever topics they are in.
When the Hub cannot read who belongs to a topic, it sends nothing to a device that
depends on it, deletes nothing, and asks again at the next pass.
Each pass first sends what waits about repositories, without a read of topics, to the
devices that want questions too. A read of topics that fails then costs a device only
its notices about questions in that pass, and the failure is reported once for the
pass. After a read that failed only after half a second or more, the pass asks for no
more topics, so many devices are not many waits. Whoever it failed for comes last in
the next pass.

A trusted front ends a person's access without telling the Hub, and a
subscription made through it carries no browser session. Nothing but the
person's next request through the front can then prove that they still have
access, so such a subscription has a term:

- **Term.** 7 days without a visit, or the operator's `pushFrontTermDays` (1 to
  30). The Hub checks the term before it encrypts a notice and again right
  before it sends, and its sweep every 30 seconds deletes what has lapsed. A
  Hub that no longer trusts a front ends these subscriptions at once. A visit
  dated more than a term ahead of the Hub's clock counts as lapsed, and the
  next visit records the clock's time, so a clock set back stretches a term to
  at most twice its length.
- **Visit.** While it is open, on any page, the dashboard asks `push.config`
  once an hour with this browser's subscription. The Hub renews the term only
  for the same person, the same device and a request through the front, and
  writes at most once an hour. The term can therefore end up to an hour early.
- **Another person in the same browser.** When the Hub does not know the
  browser's subscription as this person's, the dashboard drops it, and nothing
  more arrives. When they subscribe the same browser subscription themselves,
  its keys prove that they hold the device, and the Hub deletes the earlier
  person's.
- **Sign out.** The dashboard's **Sign out** drops the subscription in the
  browser and deletes it at the Hub, each whether or not the other can, and
  then sends the person to the access gateway. The Hub knows no sign-out
  address of the gateway, so the dashboard says this step and does not take it.
- **What stays.** When access ends only at the gateway and the person did not
  sign out in the dashboard, notices can still arrive until the term since
  their last visit has passed: at most 7 days by default. They have fixed text
  without titles or repository content, and opening one leads to the gateway.
  To end them at once, revoke the viewer at the Hub
  (`revoke hub.json viewer <viewer>`).

#### Governed delivery and payload safety

- **Governed outbound transport.** Every Web Push send runs asynchronously off
  the Hub's request and mutation path through `governedCall`
  ([ADR-0021](../docs/adr/ADR-0021-outbound-calls-are-governed.md)) with
  strict deadlines (10 s), per-endpoint and hub-wide hourly budgets, bounded
  concurrency (4), and per-origin circuit breakers
  ([hub-resilience.md](hub-resilience.md)). Resolve and pin the push service
  destination via [DNS pinning](../GLOSSARY.md#dns-pinning) immediately before
  each send; reject loopback, link-local, metadata, carrier-grade NAT/Tailscale, and
  private network address ranges, connect TLS directly to the pinned IP with
  SNI verification, enforce the built-in browser push-service destination
  allowlist (Safari, Chrome/Chromium, Firefox, Edge), and forbid redirects.
- **Terminal cleanup.** Delete a subscription immediately on `404` or `410`
  from the push service (without tripping the origin circuit breaker), or
  after 5 consecutive delivery failures. Honor `429` `Retry-After` without
  deleting the subscription or tripping the breaker.
- **Re-check grants before every send.** Immediately before encrypting each
  notification (`aes128gcm` Web Push encryption + ES256 VAPID JWT), re-verify
  the viewer's active grant, browser session or term, repository access, and host
  visibility (for `publication-waiting`). Never emit a notification for a
  repository the viewer can no longer read. A topic gives no right to one: it
  only keeps the device, and the notice about questions names no repository.
- **Audience-safe minimal payloads only.** Send only an opaque event kind, a
  fixed plain-English title and status line, an opaque hashed deduplication
  tag, a relative target path (for example `/#merge/<id>` or `/#work/<id>`),
  and an optional ready-to-merge count. Never place repository names, issue or
  PR titles, tokens, code diffs, secret values, or comment bodies on the lock
  screen. The worker renders its own fixed text from the event kind, and
  for questions from their number.
- **Safe click routing.** `isSafePushTargetPath` (in `@jig/protocol/web-push`)
  validates that click target paths are strictly same-origin relative paths
  starting with `/` (rejecting `//`, `/\`, backslashes, control characters,
  and external origins). The service worker's `notificationclick` handler
  permits only root-page notification views in the URL fragment. It
  falls back to `/` for any rejected path and navigates only; no push payload
  can authorize or submit a write.
- **Incremental inspection, deduplication, burst summary, and backlog suppression.**
  The delivery worker reads only changed work IDs from `stream_delta` (never
  scanning all items per send) and persists bounded pending work atomically
  with its cursor in `<databasePath>.push`. On first switch-on, the cursor and
  existing open-pull transition baselines initialize to the current serial so
  pre-existing backlog sends nothing. Delivered transition receipts persist in
  `<databasePath>.push` (retained for 30 days, capped at 50,000 rows and pruned
  periodically) so repeated webhooks, second sweeps, and Hub restarts do not
  re-emit a transition within that retention window (for `pr-ready`, once per
  verified `headSha`; a timeout after the send started settles at-most-once,
  while a process crash after a remote push send but before the local receipt
  commit can repeat).
  Multiple undelivered transitions for a device in one coalesced pass (for
  example 200 parked decisions) collapse into one summary notification.

#### One number on the icon

Decided on 2026-12-29 and not built yet
([ADR-0039](../docs/adr/ADR-0039-topic-membership-gives-access-and-only-a-person-answers.md),
[design](topics-and-decisions.md#in-the-dashboard)): the app's icon will count
everything that waits for the person, the same number as in the menu and the page
title. `/#merge/<id>` will open that pull request in the Inbox's tab *Merges*. The act, its words and its checks stay. Today the icon and the page
title count only pull requests that are ready to merge.

A [notice about questions](#notices-that-an-agents-questions-wait) does not change
that number yet. What a device keeps of a topic is
[open](../docs/adr/ADR-0039-topic-membership-gives-access-and-only-a-person-answers.md#before-sharing-is-built),
and is settled before sharing is built.

#### Seed boundary and transition positions

The Hub keeps the Push seed boundary and its captured baseline entries in
its own database, inside the transaction that fixes the boundary and before
the companion store seals them. A failed stage or seal therefore leaves the
same serial and entries to resume after a restart instead of taking a later
boundary that would count the decisions in between as backlog. If the Hub
cannot commit the capture, it pauses writes until recovery. The Hub clears
the capture once the companion store applies it. The capture is
derived from Hub decisions and holds no device endpoint or VAPID key, but it
is included in Hub database backups; device subscriptions, delivery receipts
and the feed cursor remain in the companion store and its backups.

A decision's transition keys are worked out before the Hub appends the
decision to the recovery log. If that inspection fails, the decision is
rolled back and refused without being appended, so no later edit can move a
transition's first position. After a crash between the log append and the
local commit, replay inspects each decision at its recorded time so expired
evidence still gives the transition its original position. The recovered
writer inspects decisions from the start, including those made before the Push
worker starts.

### Post-1.0 extension path: thin native shell over the Hub URL (not built)

If teams later require App Store distribution, native biometric lock, or a
unified switcher across several self-hosted hubs, Jig can layer a thin native
shell over the exact same Hub-served dashboard without rewriting the UI:

- **Hosted-URL WebView shell.** The native binary contains only Hub URL
  onboarding (QR code or manual entry), a per-instance isolated WebView store
  (for example separate `WKWebsiteDataStore` instances on iOS), biometric
  gating, and a thin native navigation/deep-link bridge. Every dashboard
  screen continues to load from the Hub's live HTTPS origin, keeping zero UI
  version skew.
- **System-browser sign-in.** Because major identity providers block embedded
  WebViews for OAuth/OIDC, sign-in runs in `ASWebAuthenticationSession` (iOS)
  or Chrome Custom Tabs (Android) and exchanges a short-lived single-use code
  for the WebView's session on `dashboardOrigin`.
- **Why this stays outside Hub 1.0.** Native Apple Push Notification service
  and Firebase Cloud Messaging credentials are bound to the app publisher's
  bundle identifier, so self-hosted hubs cannot push directly to an App Store
  binary without either a Jig-operated stateless push-relay service (carrying
  only opaque wakeups) or per-org binary re-signing. Shipping the PWA first
  and adding Web Push next validates mobile demand with zero relay
  infrastructure.

## Build order

1. **Installable PWA shell and cache-safe service worker (built).** Manifest,
   192/512/maskable and 180 Apple touch icons, mobile metadata, four-edge
   safe-area insets, CSP `worker-src 'self'` and `manifest-src 'self'`,
   `/sw.js` static serving through Hub and front, server kill switch
   (`"serviceWorker": false`), offline fallback page, and Chromium phone
   verification.
2. **Hub Web Push storage, VAPID provisioning, governed delivery, and Dashboard UI (built).**
   External VAPID key storage (`push-init`), `push.config` / `push.subscribe` /
   `push.unsubscribe` operations, grant re-verification before send, egress
   checks with DNS pinning, deduplication, burst summary, `404`/`410` cleanup,
   Dashboard Account per-device switch with 4 plain-word event kinds (shown
   only when the Hub can send; it rechecks the browser when the page is shown
   again), service
   worker `push`/`notificationclick` handlers, and ready-to-merge count on the
   page title and app icon badge.
3. **Live physical-phone verification (not built).** Verify Home Screen
   installation, safe-area rendering, offline fallback, foreground feed resume
   and Web Push delivery on iOS Safari (16.4+) and Android Chrome over real
   Tailscale.

## Left out

- **Bundled hybrid apps (Capacitor local bundle / Tauri v2 Mobile).** Loading
  bundled HTML from `capacitor://localhost` or `tauri://localhost` breaks
  same-origin authentication and exact `Origin` CSRF checks, introduces
  protocol/UI version skew against self-hosted hubs, and adds native build
  toolchains for no gain over a Hub-served PWA.
- **Separate native UI codebases (React Native, Flutter, native iOS or Android UI toolkits).**
  Duplicating Relay's views across a second UI stack violates the
  single-codebase goal.
- **Offline write queues.** Every action (merge, steering, decision answer,
  dispatch) requires live authority and evidence checks at the owning service;
  offline views are strictly read-only stale indicators or the offline
  fallback page.
- **Central native push relay in Hub 1.0.** Deferred to the optional
  post-1.0 native-shell work so self-hosted Hub 1.0 installations have zero
  external push-relay dependency.
