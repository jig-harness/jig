# Mobile access and notifications for the hosted Hub

**What problem this solves.** A person away from their computer needs to open
the hosted Hub from their phone's home screen, receive alerts when a pull
request parks or becomes ready to merge, and act without switching to a
separate mobile codebase or fighting version skew across self-hosted hubs.
Building a second native interface or bundling the dashboard into an app-store
binary splits maintenance, breaks same-origin browser security guarantees, and
forces every self-hosted Hub through a central push relay.

This proposal extends [plan items 33, 42, 49 and 63](plan.md) alongside
[the hosted hub](hosted-hub.md), [application boundaries](hub-application.md),
[interfaces and integrations](hub-interfaces.md),
[enterprise hub authentication](hub-enterprise-auth.md) and
[notebooks and notifications](post-hub-experience.md). The standalone dispatch
dashboard already builds a [web app manifest](../GLOSSARY.md#web-app-manifest),
launcher icons, safe-area layout insets and a cache-safe
[service worker](../GLOSSARY.md#service-worker) (`dashboard/build.ts`,
`dashboard/src/sw.ts`, `plugin/dispatch/dashboard.ts`). This design carries
that shell into Hub 1.0 and specifies Web Push delivery and the deferred
post-1.0 native-shell extension path.

## How it works

### One codebase, served by the Hub

Hub 1.0 delivers mobile access as an installable
[Progressive Web App (PWA)](../GLOSSARY.md#progressive-web-app-pwa) served
directly from the Hub's `auth` listener (or private-network front in `front`
mode) with [Web Push](../GLOSSARY.md#web-push) notifications. No second UI
codebase, no mobile app server and no app-store binary are required for Hub
1.0.

| Requirement | How the Hub-served PWA satisfies it |
| --- | --- |
| Single dashboard codebase | Reuses Relay's responsive React, Base UI, Tailwind CSS and TanStack views unchanged across desktop and phone widths ([Relay kit](prototypes/relay-dashboard/README.md)). |
| Same-origin authentication and CSRF | Runs on `auth.public_url`, preserving `__Host-jig_session` cookies, exact `Origin` matching, `X-Jig-Csrf` synchronizer tokens, [OpenID Connect (OIDC)](../GLOSSARY.md#oidc) and GitHub OAuth redirects, and `auth.mode: front` private fronts ([listener matrix](hub-protocol/README.md#four-listener-topology)). |
| Zero UI version skew | Every Hub release serves its matching static app assets; rolling upgrades and exchange-version withdrawals apply immediately on reload ([rolling upgrades](hub-rolling-upgrades.md)). |
| Self-hosted notifications without a central relay | Each Hub generates its own [VAPID (Voluntary Application Server Identification)](../GLOSSARY.md#vapid-voluntary-application-server-identification) key pair and delivers Web Push directly to browser push services (Apple, Google, Mozilla). |
| Per-instance isolation | Each Hub URL installs as its own origin and home-screen icon, matching the Hub's prohibition against cross-instance session reuse ([hub-interfaces.md](hub-interfaces.md#who-can-do-what)). |

### Installable shell contract

The dashboard build emits the same installable shell artifacts for both the
standalone dispatch dashboard and the Hub 1.0 app bundle:

- **Web app manifest (`GET /manifest.webmanifest`).** Declares `id: "/"`,
  `start_url: "/"`, `scope: "/"`, `display: "standalone"`,
  `display_override: ["standalone", "minimal-ui"]`, light/dark theme colors,
  and PNG launcher icons (192x192 `any`, 512x512 `any`, and 512x512
  [maskable icon](../GLOSSARY.md#maskable-icon)). The HTML page links it with
  `crossorigin="use-credentials"` so cookie-authenticated fronts and the Hub
  `auth` listener admit the manifest request.
- **Mobile platform metadata.** The page sets
  `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">`,
  `<link rel="apple-touch-icon" sizes="180x180" href="/icons/apple-touch-icon.png">`,
  `mobile-web-app-capable`, `apple-mobile-web-app-capable`,
  `apple-mobile-web-app-status-bar-style`, `apple-mobile-web-app-title`, and
  light/dark `theme-color` tags. Refused pages (`refused.html`) omit every
  installable tag.
- **Safe-area insets.** Sticky headers, fixed phone bottom navigation, main
  containers, footers and toasts apply `env(safe-area-inset-top)`,
  `env(safe-area-inset-right)`, `env(safe-area-inset-bottom)` and
  `env(safe-area-inset-left)` so notched and home-indicator phones never clip
  controls in portrait or landscape standalone windows.
- **Content Security Policy ([CSP](../GLOSSARY.md#content-security-policy-csp)).** Pages serving the app add
  `worker-src 'self'` alongside `manifest-src 'self'` while keeping
  `script-src` pinned to the bundle's integrity policy. Refused pages keep
  `script-src 'none'` and omit `worker-src`.
- **Tokenless install invariant.** A token-gated address (`?token=...`) never
  registers the service worker and never offers home-screen installation, so
  a secret query token can never be pinned onto a home screen or cached by a
  worker.

### Safe service worker boundary

The dashboard registers `/sw.js` (`{ scope: "/", updateViaCache: "none" }`)
only inside a [secure context](../GLOSSARY.md#secure-context) without a URL
token. The server serves `/sw.js` with `Content-Type: text/javascript; charset=utf-8`,
`Cache-Control: no-store`, `Service-Worker-Allowed: /`,
`Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, and
`Content-Security-Policy: default-src 'none'; connect-src 'self'`.

The service worker obeys strict confidentiality and freshness invariants so it
never weakens [session revocation](hub-enterprise-auth.md#sessions-cookies-csrf-logout-and-revocation)
or [feed invalidation](hub-application.md#one-feed-for-the-whole-dashboard):

1. **Allowlisted static shell only.** Cache Storage holds only an explicit
   allowlist of non-sensitive static assets (launcher icons and, once Hub 1.0
   splits assets, immutable content-hashed static bundles), keyed by a
   deterministic build digest. On `activate`, delete every cache bucket whose
   name does not match the active build digest.
2. **Never cache authenticated or dynamic routes.** Strictly bypass caching
   for `/feed/*`, `/auth/*`, `/mcp`, `/webhooks/*`, `/v1/*`, `/state`,
   `/rows`, `/scoreboard`, `/health`, `/checks`, `/capacity`, `/pr`,
   `/receipt`, `/changes`, `/act/*`, `/manifest.webmanifest`, `/sw.js`, any
   non-`GET` request, any URL carrying query parameters, any cross-origin
   request, and any response with `Cache-Control: no-store`. Non-navigation
   dynamic requests pass directly to the network without worker interception
   so 30-second [long poll](../GLOSSARY.md#long-poll) feeds and
   [sandboxed report frames](post-hub-experience.md#read-a-living-report)
   never contend with the worker.
3. **Explicit offline navigation fallback.** When a `GET` navigation request
   fails because the network or Hub is unreachable, return a minimal static
   `503` offline page (`Cache-Control: no-store`) explaining that the Hub is
   unreachable and offering reload. Never serve stale authenticated HTML or
   cached work rows as live state.
4. **Immediate cache purge on logout or revocation.** The page posts a
   `JIG_SW_CLEAR_CACHE` message to the service worker (and clears
   `window.caches`) on sign-out, account switch, grant narrowing, `401`/`403`
   refusal, or reset before repainting.
5. **Version withdrawal compatibility.** Because HTML documents and `/sw.js`
   are never pinned across reloads, withdrawing an exchange version under
   [rolling upgrades](hub-rolling-upgrades.md#know-what-is-running) stops
   older clients immediately: upon receiving `version-incompatible`, the page
   triggers a worker update and reloads the verified successor.

### Web Push notifications in Hub 1.0

Web Push delivers native lock-screen alerts on Android browsers and on iOS
16.4+ for home-screen PWAs without an app-store binary or central push server.

#### Key management and storage

- Each Hub instance provisions one ECDSA P-256 VAPID key pair stored outside
  SQLite beside `auth.secret_file` (mode `0600` on the process adapter; an
  encrypted platform secret on the Cloudflare adapter). Private VAPID keys
  never enter SQLite or enrollment backups.
- Device subscriptions live in the Hub's `directory` partition, keyed by
  `(instanceId, viewer, subscriptionId)`, storing `sessionHash` (when bound
  to a browser session), `endpoint`, `p256dh`, `authSecret`, `eventKinds`,
  `createdAtMs`, `lastDeliveredAtMs`, and `failureCount`. Like browser
  sessions, push subscriptions are ephemeral device state excluded from
  enrollment backups so restores never resurrect revoked devices.
- Enforce a per-viewer cap on active subscriptions (10 devices per viewer),
  rejecting excess registrations cleanly and pruning expired endpoints.

#### Viewer operations

All Web Push endpoints mount on the Hub's `auth` listener (and `feed` behind
a trusted private front), requiring an active authenticated viewer session,
exact `Origin` match and valid `X-Jig-Csrf` token:

| Operation | Route | Behavior |
| --- | --- | --- |
| `push.config` | `GET /feed/push/config` (or capability field in `viewer.hello`) | Returns `{ enabled, vapidPublicKey }` for the bound Hub instance. |
| `push.subscribe` | `POST /feed/push/subscribe` | Validates HTTPS endpoint URL, `p256dh` / `auth` key lengths, allowed `eventKinds` (`need-parked`, `pr-ready`, `followup-failed`, `notebook-answer`), and egress policy before upserting the device subscription bound to `(instanceId, viewer, grantRevision)`. |
| `push.unsubscribe` | `POST /feed/push/unsubscribe` | Deletes the caller's matching subscription immediately and idempotently. |

Logout (`/auth/logout`), logout-all (`/auth/logout-all`), viewer revocation
(`admin.revoke`), and grant narrowing that removes all accessible repositories
delete the affected subscriptions in the same transaction before
acknowledging.

#### Governed delivery and payload safety

- **Governed outbound transport.** Every Web Push send runs through the Hub's
  [governed outbound transport](../docs/adr/ADR-0021-outbound-calls-are-governed.md)
  with strict deadlines, per-endpoint rate limits, bounded concurrency and
  circuit breakers ([hub-resilience.md](hub-resilience.md)). Resolve and pin
  the push service destination immediately before each send; reject loopback,
  link-local, metadata and private network address ranges, and forbid redirects.
- **Terminal cleanup.** Delete a subscription immediately on `404` or `410`
  from the push service, or after consecutive delivery failures past the
  bounded retry limit.
- **Re-check grants before every send.** Immediately before encrypting a
  notification, re-verify the viewer's active grants and repository access.
  Never enqueue or emit a notification for a repository the viewer can no
  longer read.
- **Audience-safe minimal payloads only.** Send only an opaque event kind, a
  short title and status line, a deduplication tag, and a relative target path
  (for example `/#inbox/<id>` or `/#merge/<id>`). Never place tokens, code
  diffs, secret values, or raw comment bodies inside push payloads.
- **Safe click routing.** The service worker's `notificationclick` handler
  accepts only same-origin relative paths starting with `/` (rejecting `//`,
  `/\`, control characters and external origins), falling back to `/` before
  focusing an existing window or opening a new one. Clicking a notification
  navigates only; no push payload can authorize or submit a write.
- **Deduplication.** Derive each notification's delivery identity from the
  underlying source transition (for example `(instanceId, workId, revision, kind)`)
  so repeated webhooks or reconciliation sweeps alert each device at most
  once.

### Post-1.0 extension path: thin native shell over the Hub URL

If teams later require App Store distribution, native biometric lock, or a
unified switcher across several self-hosted hubs, Jig can layer a thin native
shell over the exact same Hub-served dashboard without rewriting the UI:

- **Hosted-URL WebView shell.** The native binary contains only Hub URL
  onboarding (QR code or manual entry), a per-instance isolated WebView store
  (for example separate `WKWebsiteDataStore` instances on iOS), biometric
  gating, and a thin native navigation/deep-link bridge (such as Capacitor in
  hosted-URL mode or Hotwire Native). Every dashboard screen continues to load
  from the Hub's live HTTPS origin, keeping zero UI version skew.
- **System-browser sign-in.** Because major identity providers block embedded
  WebViews for OAuth/OIDC, sign-in runs in `ASWebAuthenticationSession` (iOS)
  or Chrome Custom Tabs (Android) and exchanges a short-lived single-use code
  for the WebView's `__Host-jig_session` cookie on `auth.public_url`.
- **Why this stays outside Hub 1.0.** Native Apple Push Notification service
  and Firebase Cloud Messaging credentials are
  bound to the app publisher's bundle identifier, which means self-hosted hubs
  cannot push directly to an App Store binary without either a Jig-operated
  stateless push-relay service (carrying only opaque wakeups) or per-org
  binary re-signing. App Store Review Guideline 4.2 also requires substantial
  native functionality beyond a wrapped page. Shipping the PWA + Web Push
  first validates mobile demand with zero relay infrastructure and leaves
  every screen ready if a native shell is added later.

## Build order

Each step ships independently and keeps standalone and Hub builds testable:

1. **PWA shell polish and cache-safe service worker (`dashboard/`, `plugin/dispatch/`).**
   Add `viewport-fit=cover`, full four-edge `env(safe-area-inset-*)` layout
   handling, `apple-touch-icon.png` (180x180), iOS/Android standalone meta
   tags, manifest polish, `worker-src 'self'` CSP, `/sw.js` static serving,
   and tokenless-only registration with unit and server tests.
2. **Hub `auth` listener static serving.** Serve the same built app assets,
   `manifest.webmanifest`, icons and `/sw.js` from the Hub `auth` listener
   with `worker-src 'self'` and hook logout/revocation/grant-narrowing into
   `JIG_SW_CLEAR_CACHE` and version-withdrawal reloads.
3. **Hub Web Push storage, VAPID provisioning and governed delivery.** Add
   external VAPID key storage, `push.config` / `push.subscribe` /
   `push.unsubscribe` operations, grant re-verification before send, egress
   checks, deduplication, and `404`/`410` cleanup.
4. **Live phone verification.** Verify Home Screen installation, safe-area
   rendering, offline launch fallback, foreground feed resume, Web Push
   delivery and click routing, and mid-session revocation on iOS Safari (16.4+)
   and Android Chrome (plus optional Play Store Trusted Web Activity).

## Left out

- **Bundled hybrid apps (Capacitor local bundle / Tauri v2 Mobile).** Loading
  bundled HTML from `capacitor://localhost` or `tauri://localhost` breaks
  `__Host-jig_session` cookies and exact `Origin` CSRF checks on the `auth`
  listener, introduces protocol/UI version skew against self-hosted hubs, and
  adds native build toolchains for no gain over a Hub-served PWA.
- **Separate native UI codebases (React Native, Flutter, native iOS or Android UI toolkits).**
  Duplicating Relay's views across a second UI stack violates the single-codebase
  goal and still requires sandboxed WebViews for living reports.
- **Offline write queues.** Every action (merge, steering, decision answer,
  Ask) requires live authority and evidence checks at the owning service;
  offline views are strictly read-only stale indicators or the offline
  fallback page.
- **Central native push relay in Hub 1.0.** Deferred to the optional
  post-1.0 native-shell work so self-hosted Hub 1.0 installations have zero
  external push-relay dependency.
