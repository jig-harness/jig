# The dispatch dashboard's page

The source of the page `jig dispatch dashboard` serves. The plugin runs from a
copy with no `node_modules`, so it carries the page as files built from here
and the pinned packages: `plugin/dispatch/dashboard-page/`, never edited by hand.

```sh
bun dashboard/build.ts            # write the built page
bun dashboard/build.ts --check    # exit 1 when it differs from a fresh build
bun dashboard/serve-fixture.ts --scenario loud   # the real server over a fixture database
bun test dashboard                # the page's tests, in Chromium where one is found
```

What the server and the page say to each other is
[`plugin/dispatch/lib/dashboard-contract.ts`](../plugin/dispatch/lib/dashboard-contract.ts).
Current PR state is read separately through `GET /pr`, with a minute cache and
bounded, deadline-protected forge calls. The historical outcome stays unchanged;
a merged or closed PR no longer presents its drive decision as actionable after
a successful refresh. Follow-up failures still need a person after merge.

The Capacity view shows account configuration, dispatcher and worker slots,
quota remaining against the window clock and reserved floor, and daily spend
against its cap. It leads with one chip an account (its slots and its lowest
quota left) and an overview of the fleet, the worker briefs, the frontier
share of the tokens, the hourly concurrency and each stage's split, and it
calls out queued work no account can start. On a wide screen the accounts
line up as one comparison matrix; on a phone each is a single-column card
whose routing state is a set of word pills, with the rest behind its one
disclosure. Open it with the Capacity tab or `g c`. It reads recent
dispatch and worker consumption from `GET /capacity` when opened or refreshed.
To try it with recorded examples, serve the `capacity` fixture and open that
tab.

Send, the page's one write, posts a card's answers from the browser straight
to GitHub with a token the person pasted in that browser
([ADR-0019](../docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md)).
The page keeps one token per GitHub account, each naming the repository
owners it answers for, and a card sends with the token for its target
repository's owner (`src/token-owners.ts`); the tokens are kept by
`src/forge-token.ts`, which also reads the single token a browser kept
before, and the settings panel is `src/send-settings.tsx`. No token reaches
the dashboard's server.

The page also names a [web app manifest](../GLOSSARY.md), launcher icons and a
cache-safe [service worker](../GLOSSARY.md) (`src/sw.ts`, `src/sw-policy.ts`),
so a phone's browser can offer to install it (`plugin/phone-access.md`).
`build.ts` writes the manifest and `sw.js`, and copies `icons/` beside the page.
The icons are PNGs rendered from Jig's mark (`website/public/brand/jig-mark-light.*`):
`icon-192.png` and `icon-512.png` as it is, `apple-touch-icon.png` (180x180 for
iOS Home Screen), and `icon-maskable-512.png` (a [maskable icon](../GLOSSARY.md)) from
`icons/jig-mark-maskable.*`, the mark at 80% on a full-bleed square, so a
launcher that crops icons to its own shape does not clip it. A new icon is
rendered again from its drawing, by any tool, and replaces the PNG here.

Every icon the page draws comes from one map, `src/icons.ts`, and each
family's container from `src/icon-word.tsx`. A word added to a set the
records name needs its entry there: `src/icons.test.ts` reads each set where
the code declares it and fails a word with no icon or word in the map.

Why the page looks and reads as it does is the
[design round](../design/prototypes/dispatch-dashboard/README.md), whose
scenarios are `fixtures.ts` here.

The site shows this page over the `loud` scenario; after a change to how the
page looks, or to that scenario, take its shots again with
`bun run dashboard-shots` in `website/`.

It has a type-check project of its own, since it needs the browser's types and
the rest of the repository must not see them; `bun run typecheck` runs both.
