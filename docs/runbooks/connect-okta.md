# Connect Okta

Use this guide to connect an organization's Okta tenant to a Jig Hub so team
members can sign in to Jig with their company accounts and receive Hub access
from their Okta groups.

## Who needs this and what you need before

Two people carry this out together:

- **The Okta administrator** creates the groups, creates the OpenID Connect
  ([OIDC](../../GLOSSARY.md#oidc)) web application in Okta, configures the
  `groups` claim on the ID token, and hands the non-secret settings and client
  secret to the Hub operator.
- **The Hub operator** configures the Hub and front on the Hub host (with
  [`--oidc-file`](../../tools/hub-install/README.md#sign-in-with-your-company)
  or `hub.json`), runs
  [`doctor`](../../packages/hub/README.md#people-of-the-companys-identity-provider),
  grants any per-person merge or fleet administration rights, and confirms the
  sign-in with two test users.

### What the Hub does not support today

State these boundaries before you start, because they decide how you deploy:

- **One provider per Hub.** A Hub connects to one OIDC provider at a time.
- **Private network only today.** People still reach the dashboard through the
  team's private network front (for example, Tailscale Serve). The private
  network still decides who can connect to the front, and the Hub's owner keeps
  access through the front (`"authMode": "both"`). Public-internet dashboard
  sign-in is not supported today.
- **No Universal Logout.** When Okta ends a person's sessions, it tells the Hub
  nothing. Use `revoke` on the Hub.
- **No Okta sign-out and no refresh tokens.** Signing out of Jig ends only the
  Hub's session (and, with `POST /auth/logout-all`, all of that person's Hub
  sessions and tokens). The browser's Okta session stays open, so signing in
  again may ask for no password. The Hub drops the access token after exchanging
  the authorization code and refuses `offline_access` in `scopes`.
- **Group changes take effect on the next sign-in.** The Hub reads a person's
  groups from the ID token at sign-in and keeps them on that Hub session for up
  to 12 hours. CLI or MCP tokens made from that session lose the groups' rights
  when it ends. Removing someone from an Okta group, unassigning them from the
  app or deactivating them in Okta does not end an open Hub session: the Hub
  operator must [revoke the person](#when-somebody-leaves-or-loses-a-group) to
  cut access at once.
- **Rights given per person do not follow Okta.** What `allow` gave somebody
  lasts for its own term (90 days unless `--days` says otherwise), whatever
  their groups are. The same holds for people who come in through the front
  without signing in (`front:` grants).
- **No group grants for merge or fleet administration.** `work.merge` and
  `fleet.admin` are refused in `groupGrants` and must be granted per person on
  the Hub with `allow`.
- **No machine lists from Okta.** Which machines a [team](../../packages/hub/README.md#teams)
  has is set on the Hub with `team`; Okta names only the groups. Nested groups
  are not followed.
- **No automated switch-off flag in the installer.** `--oidc-file` turns company
  sign-in on or rotates the secret; switching it off edits `front.json` and
  `hub.json` and restarts both services.

> **Verification note:** Hub behavior in this guide comes from the code on
> `main`, and its steps on the Hub were followed with another OpenID provider.
> Nothing here was tried against a live Okta tenant. Okta's menus,
> settings and limits come from Okta's published documentation (December 2026).
> Where that documentation is silent, differs between pages or depends on your
> org, the text says *(not verified live)*.

### Before you start

Have these ready before opening the Okta Admin Console:

1. **Okta administrator access** to create groups, manage people and
   assignments, and create an OIDC web application integration.
2. **The dashboard address from the Hub operator** (`dashboardOrigin` in
   `hub.json`): an HTTPS origin in lower case with no path and no trailing
   slash, for example `https://jig.example.com`. On a Hub from the
   installer it has a port, such as
   `https://machine.your-tailnet.ts.net:8450`, and the port belongs to it.
3. **Your Okta Org Authorization Server issuer:** your Okta domain exactly, such
   as `https://your-company.okta.com`, with HTTPS, no `/oauth2/default`, no
   trailing slash, and no query or fragment. The Hub uses Okta's built-in Org
   Authorization Server, which is available without the API Access Management
   add-on, publishes discovery at `<issuer>/.well-known/openid-configuration`,
   supports `S256` [PKCE](../../GLOSSARY.md#pkce), signs ID tokens with `RS256`
   (the Hub accepts `RS256` with at least 2,048-bit keys and `ES256` on
   `P-256`), and puts `groups` in the ID token. The issuer host must resolve to
   a public network address, and the Hub does not follow HTTP redirects on OIDC
   requests. If your org has a custom URL domain, Okta may sign the app's ID
   tokens with that domain as issuer. Open the app's **Sign On** tab after you
   create it and give the Hub exactly the address that its issuer setting shows;
   avoid **Dynamic** *(not verified live)*.
4. **The Okta groups and Hub rights you plan to use.** Pick a shared prefix such
   as `jig-` (for example `jig-admins` and `jig-readers`) so the ID token
   carries only Jig's groups.
5. **A secure way to hand over the client secret:** a shared password manager or
   secrets vault, never chat, email, issue comments, or a repository.
6. **Two test people in Okta** (one with broader rights, one read-only) who can
   also reach the Hub's private network.

## Set up the Okta web application

### 1. Create the groups

1. In the Okta Admin Console, open **Directory › Groups** and select **Add
   Group**.
2. Create each group that maps to Hub rights (for example, `jig-admins` and
   `jig-readers`) and assign the intended people — including your two test
   people under **Directory › People**.
3. Check who else can change them. The Hub knows a group only by its name, so
   whoever can add members to `jig-admins`, by hand, with a group rule or through
   an import, gives them that group's rights on the Hub. The same holds for
   whoever can create another group of that name that the claim also sends. Keep
   these groups to administrators whom you trust with the Hub.

### 2. Register the web application

1. In the left navigation, open **Applications › Applications** (labeled
   **Applications and Resources › Applications** in newer Admin Console layouts;
   *not verified live*).
2. Select **Create App Integration** (select **Classic experience** if asked;
   *not verified live*).
3. Choose sign-in method **OIDC - OpenID Connect** and application type **Web
   Application**, then select **Next**.
4. Fill in the web application settings:
   - **App integration name:** `Jig` (or a name that identifies this Hub).
   - **Client definition**, if it is shown: **Configure in Okta**.
   - **Grant type:** keep **Authorization Code** selected. The Hub uses
     Authorization Code flow with `S256` PKCE and HTTP Basic client
     authentication (`client_secret_basic`). Do not turn on Implicit flow or
     Refresh Token.
   - **Proof of possession:** leave
     `Require Demonstrating Proof of Possession (DPoP) header in token requests`
     off. The Hub sends no such header, so Okta would refuse every sign-in.
   - **Sign-in redirect address (`Sign-in redirect URIs`):** enter
     `<dashboardOrigin>/auth/callback` — for example,
     `https://jig.example.com/auth/callback`. Match scheme, lower-case host,
     port (if non-443), and path exactly, with no trailing slash. Do not allow a
     wildcard.
   - **Sign-out redirect address (`Sign-out redirect URIs`):** leave empty. The
     Hub signs out locally (`POST /auth/logout` and `POST /auth/logout-all`) and
     never redirects the browser to Okta on sign-out.
5. Under **Assignments**, choose **Controlled access** › **Limit access to
   selected groups**, add the Jig groups (for example, `jig-admins` and
   `jig-readers`), and select **Save**. Leave Federation Broker Mode off: it lets
   everyone in the org reach the app without an assignment.
6. Open the app's **Assignments** tab and confirm every intended group is listed
   (if not, select **Assign › Assign to Groups**, assign each group, and save).

### 3. Scopes

The Hub sends the `scopes` list from `oidc` on every authorization request. It
requires `openid`, rejects `offline_access`, and allows at most 20 scopes.

For Okta's Org Authorization Server, use:

```json
["openid", "profile", "email", "groups"]
```

- `openid` is required by OIDC and by the Hub.
- `profile` supplies the display name (`name`) shown on refusal pages and in
  `viewers /etc/jig/hub.json`.
- `email` supplies the email address (`email`). The Hub drops the email if the
  token marks `email_verified` as `false` or `"false"`.
- `groups` requests the group claim configured on the application so Okta
  populates it in the ID token during Authorization Code flow.

### 4. Add the `groups` claim to the ID token (and stay under its limits)

1. Open the Jig app integration in Okta and select the **Sign On** tab.
2. In the **OpenID Connect ID Token** section, select **Edit**.
3. Set **Group claim type** to **Filter**.
4. Set the claim name to `groups` (matching `groupClaim` in `hub.json`), choose
   **Matches regex**, and enter a narrow pattern that matches only Jig's groups
   — for example, `jig-.*`. Avoid `.*` unless every user belongs to very few
   groups.
5. Select **Save**. (If Okta shows **More › Refresh Application Data** on the
   app page, select it after changing token settings.)

Respect both sides' limits on the `groups` claim:

- **Okta's 100-group limit:** Okta's OpenID Connect reference says that a
  request fails when more than 100 groups match the filter. Its page on OIDC
  apps limits this to grant types other than Authorization Code, which the Hub
  uses *(not verified live)*. A narrow prefix such as `jig-.*` keeps every
  user well under 100 groups either way. Okta's **Filter** matches Okta-native
  groups; organizations pulling external directory groups (such as Active
  Directory) may need an **Expression** claim instead *(documented by Okta, not
  verified live)*.
- **The Hub's limits (200 groups and 64 KiB token):** The Hub rejects any ID
  token larger than 64 KiB, rejects a `groups` claim that is not an array of
  non-empty strings of at most 256 characters each, and treats more than 200
  groups — or a provider overage marker (`hasgroups: true` or `_claim_names`
  naming `groupClaim`) — as `too-many`. When `too-many` happens, the Hub counts
  **no groups at all** for that sign-in rather than applying a partial list.

## Hand values and the client secret to the Hub operator

Open the Jig app's **General** tab and locate **Client Credentials**. Separate
what is secret from what is not. Under **Client authentication**, **Client
secret** must be selected:

| Value | Secret? | Where to find it / what to send |
| --- | --- | --- |
| `issuer` | No | Your Okta Org Authorization Server domain exactly, e.g. `https://your-company.okta.com` (no `/oauth2/default`, no trailing slash). |
| `clientId` | No | **Client ID** under **General › Client Credentials**. |
| `scopes` | No | `["openid", "profile", "email", "groups"]`. |
| `endpointHosts` | No | `[]` when Okta's authorization, token, and key endpoints all use the issuer's hostname. Otherwise list each additional lower-case hostname (no scheme or path, up to 10). |
| `groupClaim` | No | `"groups"` (must match the claim name under **Sign On › OpenID Connect ID Token**). |
| Group mapping | No | Exact case-sensitive Okta group names and the repositories, capabilities, and `fleetScope` for each. |
| **Client secret** | **Yes** | **Client secret** under **General › Client Credentials**. Hand over only through a shared password manager or secrets vault (or an encrypted, expiring transfer). Never send it in chat, email, tickets, or Git. |

### What the Hub operator does with them

1. Write the client secret alone (8 to 1,024 visible ASCII characters, no extra
   labels or blank lines) into a private file owned by the installing user with
   mode `0600` — for example, `$HOME/.jig-hub-install/oidc-client-secret`. Create
   the file empty and private first, then paste the secret in an editor. A secret
   typed into a command stays in the shell's history:

   ```sh
   install -m 600 /dev/null "$HOME/.jig-hub-install/oidc-client-secret"
   ```

2. Write `$HOME/.jig-hub-install/oidc.json` with all seven required fields of
   `oidc` (see the worked example below), setting `clientSecretFile` to the
   absolute path of that secret file.
3. Run the installer with
   [`--oidc-file`](../../tools/hub-install/README.md#sign-in-with-your-company),
   from the checkout and commit that the Hub was installed from (it refuses
   another commit):

   ```sh
   bun --no-env-file tools/hub-install/main.ts \
     --key "$HOME/.jig-hub-install/release.key" \
     --oidc-file "$HOME/.jig-hub-install/oidc.json"
   ```

   The installer validates the settings before building, copies the secret to
   `/var/lib/jig-hub/oidc-client-secret` (mode `0600`, owned by `jig-hub`), sets
   `"authMode": "both"`, adds `listeners.auth` on a private Unix socket, sets
   `hubAuthSocketPath` in `/etc/jig/front.json`, and restarts both services.
   Company sign-in is on from then, and the installer ends by saying what is
   left. On a Hub that has no repository yet, run it again without `--oidc-file`
   to connect one; company sign-in stays on.
4. Delete the temporary secret file (`$HOME/.jig-hub-install/oidc-client-secret`)
   immediately afterwards, and the copy in the password manager or vault that
   you used to hand it over.
5. Run `doctor` before anyone signs in:

   ```sh
   sudo "$(bun -p process.execPath)" --no-env-file tools/hub-install/doctor.ts \
     --installed "/opt/jig/<commit>"
   ```

   On a non-installer layout, run
   `bun --no-env-file --no-install main.js doctor hub.json` as the Hub's
   account; that one prints no `host name` line. Confirm `settings`, `redirect`,
   `secret`, `provider`, `issuer`, `front`, `people`, and `host name` are `ok`
   (`groups` says `warn` until the first sign-in). When `people` warns, company
   sign-in lets nobody in, or the running Hub is of an earlier release and cannot
   tell: the line says which, and what to do. Compare the `redirect` line verbatim
   against **Sign-in redirect URIs** in Okta. `secret` says only that the file is
   private and well formed: whether Okta accepts the secret shows at the first
   sign-in.
6. Read the name in the `front` line. Everybody with a `front:` grant comes in
   without Okta, and keeps doing so after they lose their Okta account. Only the
   owner should have one, and `doctor` does not know who that is. Revoke the
   others with `revoke /etc/jig/hub.json viewer front:<identity>`. On a Hub that
   was just installed nobody has one: after the wait in step 7, give the owner
   theirs with `allow /etc/jig/hub.json front:<identity> --scope <file>`.
7. On a Hub that was just installed, wait six minutes after its first start. Until
   then nobody can sign in and `allow` is refused, and no line of `doctor` says
   so. A Hub that was restored can wait longer, for work that was under way:
   `/ready` says until when, or what it waits for.

> **Rotating the secret vs. changing groups later:** Re-running the installer
> with `--oidc-file` rotates the client secret when all other fields of `oidc`
> match `/etc/jig/hub.json`. In Okta, generate the second secret, hand it over,
> sign in once with it, and then set the old one to **Inactive**: until then Okta
> accepts both. The installer refuses settings that differ from those already
> in `/etc/jig/hub.json`: edit `groupGrants` or other fields directly in
> `/etc/jig/hub.json` and run `sudo systemctl restart jig-hub.service`.

### Run the Hub's own commands

`viewers`, `allow` and `revoke` below work only as the Hub's account. On a Hub
from the installer, go to `/opt/jig/<commit>/hub` and put this before each of
them:

```sh
sudo -H -u jig-hub "$(bun -p process.execPath)" --no-env-file --no-install main.js
```

For example, add `viewers /etc/jig/hub.json` to list everybody with their grants
and tokens.

## Map Okta groups to Hub rights

Each entry in `groupGrants` (up to 200 entries, each group name 1 to 256
characters) maps one exact Okta group name to:

- **`repositories`:** `"all"` (every repository the Hub serves when a request is
  checked, so also each one that is added to the Hub later) or a list of
  lower-case `owner/name` strings (up to 500 per entry).
- **`capabilities`:** a subset of `work.read`, `work.operate`, `health.read`,
  and `fleet.read`.
  - Interactive work actions (retry, hold, release, stop, start work, publish,
    answer a question) require both `work.read` and `work.operate`.
  - `work.merge` and `fleet.admin` are **refused** in `groupGrants`; the Hub
    operator grants them per person with `allow` (and `work.merge` requires
    `forgeLogin` or `forgeLogins` in that person's scope file).
- **`fleetScope`:** `"none"`, `"all"`, or `"team-scoped"` for the machines of the
  [teams](../../packages/hub/README.md#teams) that name the group, with
  `health.read` or `fleet.read` beside it. A group shows machines only beside
  its own repositories.

How grants combine:

- A person holds each matching group's grant and any per-person `allow` grant
  side by side. Grants never cross-multiply: `work.read` on `acme/app` and
  `work.operate` on `acme/ops` never let someone operate `acme/app`.
- Changing `groupGrants` in `hub.json` takes effect after restarting the Hub.
  Narrowing a group's rights also narrows open sessions from that start on;
  changing `issuer` or `groupClaim` ends every open OIDC session at startup, and
  the CLI and MCP tokens made in them. A token that you made on the server with
  `token` goes on until it ends, at most 24 hours later.
- With another `issuer`, everybody also gets a new `oidc:` name. What `allow` gave
  the old name does not count for the new one, and neither does a revocation: give
  each again before anybody signs in.
- Revoking a person (`revoke /etc/jig/hub.json viewer <viewer>`) locks them out
  at once even if they remain in an Okta group, until `allow` lifts the
  revocation.
- `allow` replaces what `allow` gave before. Without `--scope` it lifts a
  revocation and also **removes the person's own grant**, such as `work.merge`.
  Give that again with `--scope` if they should keep it.

### When somebody leaves or loses a group

1. Take the person out of the group, or deactivate them, in Okta.
2. On the Hub, run `revoke /etc/jig/hub.json viewer <viewer>`. It ends their
   sessions and tokens, their own grant and any later sign-in at once.
3. If they still belong to another Jig group, run
   `allow /etc/jig/hub.json <viewer>` without `--scope`, and they sign in anew
   with the groups that they have now.
4. Look in `viewers` for a second name of the same person, `front:<identity>`,
   and revoke it too.

### Worked example

Suppose an organization serves two repositories (`acme/app` and `acme/ops`) and
uses two Okta groups:

- `jig-admins` can read and operate every served repository and view fleet and
  health data.
- `jig-readers` can only read `acme/app` and cannot see `acme/ops` or any
  machine.

`$HOME/.jig-hub-install/oidc.json` (all seven fields are required):

```json
{
  "issuer": "https://your-company.okta.com",
  "clientId": "0oa1exampleclientid00",
  "clientSecretFile": "/home/operator/.jig-hub-install/oidc-client-secret",
  "scopes": ["openid", "profile", "email", "groups"],
  "endpointHosts": [],
  "groupClaim": "groups",
  "groupGrants": [
    {
      "group": "jig-admins",
      "repositories": "all",
      "capabilities": ["work.read", "work.operate", "health.read", "fleet.read"],
      "fleetScope": "all"
    },
    {
      "group": "jig-readers",
      "repositories": ["acme/app"],
      "capabilities": ["work.read"],
      "fleetScope": "none"
    }
  ]
}
```

If one member of `jig-admins` (`ada@example.com`, Okta user ID `00u1exampleada00`)
should also merge from the dashboard, the Hub operator grants `work.merge` per
person with `allow` (using `oidc-subject:<okta-user-id>` before first sign-in,
or the `oidc:<digest>` principal printed by `viewers /etc/jig/hub.json`). This
grant stays for 90 days, also when Ada leaves `jig-admins`. Save it as
`/var/tmp/ada-merge.json`, where the Hub's account can read it:

```json
{
  "capabilities": ["work.read", "work.merge"],
  "repositories": ["acme/app", "acme/ops"],
  "fleetScope": "none",
  "forgeLogin": "ada-octo"
}
```

```sh
sudo -H -u jig-hub "$(bun -p process.execPath)" --no-env-file --no-install main.js \
  allow /etc/jig/hub.json oidc-subject:00u1exampleada00 \
  --scope /var/tmp/ada-merge.json
```

## Try it with two people

Test with two real people (or test accounts) in Okta — one in `jig-admins`, one
in `jig-readers` — who can reach the Hub's private network *(end-to-end steps
against a live Okta tenant: not verified live)*:

1. **Check `doctor` before signing in.** Run `doctor` on the Hub host and
   confirm `settings`, `redirect`, `secret`, `provider`, `issuer`, `front`,
   `people`, and `host name` pass (`groups` warns until the first sign-in).
2. **Sign in as the broader user (`jig-admins`).** Open the dashboard at
   `<dashboardOrigin>` (if this person is also the gateway owner, open the
   Account page). Select **Sign in with your company**, sign in at Okta, and
   confirm the browser returns to the dashboard showing both `acme/app` and
   `acme/ops`, fleet/health views, and work controls.
3. **Sign in as the read-only user (`jig-readers`).** In a separate browser
   profile or private window, open `<dashboardOrigin>`, select **Sign in with
   your company**, and sign in at Okta. Confirm this person sees only
   `acme/app`, sees nothing of `acme/ops` or any machine, and has no operate or
   merge controls.
4. **Re-run `doctor`.** Confirm:
   - `groups` now prints `ok`: `Every sign-in since the Hub started named its groups (2).`
     The number counts sign-ins, also refused ones, so it can be higher.
   - `front` names nobody but the Hub's owner. `ok` means one name at most, not
     that it is the right one.
5. **Check sign-out.** On the Account page, select **Sign out**. Confirm the
   page signs out of Jig and shows the note that the company's own sign-in stays
   open in the browser.
6. **Optional: verify immediate revocation.** On the Hub host, run
   `viewers /etc/jig/hub.json` to find the read-only user's `oidc:<digest>`
   name, run `revoke /etc/jig/hub.json viewer oidc:<digest>`, and confirm their
   next request is refused immediately even though they are still in
   `jig-readers`. Run `allow /etc/jig/hub.json oidc:<digest>` (without
   `--scope`) to lift the revocation when done. Use the read-only person for
   this: it would remove another person's own grant.

## When it goes wrong

### The person sees "You have no access to this Hub" (HTTP 403)

Okta signed the person in and the Hub verified the ID token, but no grant gave
them access. The page shows their **Name**, **Email** (if verified), and **Your
name on this Hub** (`oidc:<digest>`), plus one of these lines:

| Line shown on the page | Cause | What to do |
| --- | --- | --- |
| `Your sign-in named no groups. The provider sends them only when it is set up to.` | The ID token had no `groupClaim` (`missing`). | In Okta, configure **Sign On › OpenID Connect ID Token** with a `groups` Filter and click **Save**; confirm `scopes` in `hub.json` includes `"groups"` and `groupClaim` matches the claim name. |
| `Your sign-in named groups in a form this Hub does not read.` | The claim was not an array of non-empty strings of at most 256 characters (`malformed`). | Check the claim filter or expression in Okta so it emits an array of group names. |
| `You are in more groups than the provider sends, so this Hub counts none.` | The user matched too many groups (`too-many`: more than 200 in the token, or an overage marker). | Tighten the Okta regex filter (for example, `jig-.*`) so the ID token includes only Jig groups. |
| `None of your groups has access to this Hub.` | None of the person's groups appears in `groupGrants` (`unmapped`). | Check exact case-sensitive group names in Okta and `hub.json`, ensure the person is in a mapped group, and restart the Hub after editing `hub.json`. |
| *(No group line shown)* | The person is in a mapped group and was revoked on the Hub (`revoke viewer`), or `groupGrants` is empty. | Hub operator checks `viewers /etc/jig/hub.json` and, if the person should come back, runs `allow /etc/jig/hub.json <viewer>` (without `--scope`) to restore group-based access. |

A revoked person who is in no mapped group sees one of the group lines above, so
look at `viewers /etc/jig/hub.json` before you change a group.

### The person sees "You are not signed in" (HTTP 403 or 503)

Sign-in failed before the Hub could open a session:

| Line shown on the page | Cause | What to do |
| --- | --- | --- |
| `This sign-in was used already, took longer than 10 minutes, or began in another browser.` | Reloaded `/auth/callback`, took longer than 10 minutes, switched browsers/windows, started two first sign-in tabs at once, or the Hub restarted mid-flow. | Select **Sign in again** in one tab and finish within 10 minutes. |
| `Your company's sign-in did not let you in.` | Okta returned an error or no authorization code (for example, the person is not assigned to the app, cancelled sign-in, or matches too many groups). | In Okta, check the app's **Assignments** tab, the groups filter and Okta's System Log. |
| `This Hub could not check the answer of your company's sign-in. If it happens again, tell the administrator of this Hub.` | Code exchange, discovery, or ID-token verification failed. | Hub operator runs `doctor` and checks the Hub log for `hub.sign-in-failed` (codes below). |
| `Nobody can sign in at the moment. Whoever is signed in already can go on. Try again in a few minutes.` | HTTP 503: Okta is unreachable or rate-limited (`provider-unavailable`), 1,000 sign-ins are open (`too-many-sign-ins`), the Hub waits after its first start or a restore (`hub-quarantined`), or it could not record the session, being busy or paused (`hub-paused`). | Look for the code in the Hub log. On a new Hub, wait six minutes; after a restore, `/ready` says what it waits for. Otherwise check Okta reachability and Hub status; open sessions continue uninterrupted. |

### Errors on Okta's page or in the dashboard

- **Redirect mismatch error on Okta's page:** Run `doctor` on the Hub host and
  copy the exact address from its `redirect` line (`<dashboardOrigin>/auth/callback`)
  into Okta's **Sign-in redirect URIs** with no trailing slash.
- **Not assigned:** Okta usually sends the browser back, and the Hub says `Your
  company's sign-in did not let you in.` Add the person's group under the app's
  **Assignments** tab. If they are signed in at Okta as somebody else, such as an
  administrator, they choose **Sign in as somebody else** on that page.
- **HTTP 429 on sign-in:** The front allows each private-network user 10 sign-in
  starts and 10 callbacks per 10 minutes; wait for the retry period shown.
- **`Your company sign-in has ended or gives no access here.`:** The 12-hour Hub
  session ended or lost access. Select **Sign in with your company** to sign in
  again, or (for the Hub owner) select **Use the access gateway instead** to
  clear the company session cookie and return to gateway access.

### Hub log `hub.sign-in-failed` codes and `doctor` failures

The Hub logs `hub.sign-in-failed` at most once a minute per `code` (never
logging secrets or raw answers):

| `code` | What to check |
| --- | --- |
| `provider-said-access-denied` | Okta let the person in but not to this app: check **Assignments** and the app's sign-in policy, then Okta's System Log. |
| `provider-said-invalid-scope` | Okta does not know one of `scopes`. |
| any other `provider-said-…` | Okta's own word for why it refused. Its System Log says more. |
| `client-refused` | `clientId` or `clientSecretFile` does not match Okta's **Client Credentials** (or the secret was rotated in Okta without updating the Hub), or the app does not allow the **Authorization Code** grant. |
| `request-refused` at the callback, while `doctor` says `ok provider` | Okta refused the code exchange. Check that the app does not require proof of possession and that **Client authentication** is **Client secret**. |
| `issuer-mismatch`, `response-issuer-mismatch` | Okta signs in another issuer's name than `issuer`, such as a custom URL domain. Compare the issuer setting on the app's **Sign On** tab. |
| `discovery-issuer-mismatch`, `redirect-refused`, `request-refused` | `issuer` in `hub.json` does not match Okta's exact issuer string (remove any trailing slash or `/oauth2/default`; the Hub does not follow redirects). |
| `discovery-endpoint-refused`, `address-refused` | A discovery endpoint uses non-HTTPS, a non-public address, or a hostname missing from `endpointHosts`. |
| `pkce-unsupported` | The provider's discovery document does not advertise `S256`. |
| `token-expired`, `token-not-yet-valid` | Check clock synchronization on the Hub host (the Hub allows 60 seconds of skew). |
| `signature-invalid`, `key-unknown`, `algorithm-refused`, `audience-mismatch`, `nonce-mismatch` | Confirm Okta signs ID tokens with `RS256` (>=2,048-bit key) or `ES256` (`P-256`), `clientId` matches `aud`/`azp`, and no proxy alters callbacks. |
| `token-malformed`, `subject-invalid`, `answer-invalid` | Okta's answer or ID token has a form the Hub does not read, for example a token over 64 KiB. Narrow the groups filter first. |
| `hub-quarantined`, `hub-paused` | The Hub itself lets nobody in: it waits six minutes after it was installed, or after a restore as long as `/ready` says, or it could not record the session, being busy or paused. Okta has no part in it. |
| `provider-unavailable`, `too-many-sign-ins` | Outbound call to Okta timed out (8 s answer / 10 s call limit), hit the circuit breaker or hourly budget (600 requests/hour), or 1,000 sign-ins are open. |

## Switch Okta sign-in off

### Stop new sign-ins in Okta

In the Okta Admin Console, go to **Applications › Applications** (or
**Applications and Resources › Applications**), find the Jig app on the
**Active** tab, and choose **Deactivate**.

This stops **new** sign-ins *(not verified live)*. It does not sign anybody out
of the Hub: open sessions (up to 12 hours) and the tokens made from them keep
working. To put one person out at once, `revoke` them. To put everybody out,
switch company sign-in off on the Hub.

### Switch company sign-in off on the Hub

The installer has no switch-off flag: running `tools/hub-install/main.ts`
without `--oidc-file` keeps existing `oidc` settings. Both settings files change,
and both services must restart: until then the old settings stay in force.
Company sign-in is off only when every check of step 5 holds. Run `viewers`,
`allow` and `revoke` [as the Hub's account](#run-the-hubs-own-commands), and edit
the two files with `sudo`.

1. **Confirm the owner's front grant.** Run `viewers /etc/jig/hub.json` and
   verify that the owner's `front:` entry has `"status": "active"` and an
   `expiresAtMs` in the future. An expired grant still says `active`, and without
   Okta it is the owner's only way in.
2. **Revoke only whoever must stay out later.** You need no revocation to end
   sessions: when the Hub starts without `oidc` in step 4, it ends every session
   that signing in opened and the tokens made in them, and forgets those people's
   devices for notices. Switching sign-in on again brings none of them back. Two
   things go on:
   - **What each person was given.** Their groups and their own grant count again
     when you switch sign-in on with the same `issuer`. Run
     `revoke /etc/jig/hub.json viewer <viewer>` for each `oidc:` viewer who must
     not return. They stay out until `allow`.
   - **A token that you made on the server with `token`** for one of these people,
     or one that they renewed from it. It works on the Hub's `feed` listener for
     at most 24 hours. `viewers` lists it, and
     `revoke /etc/jig/hub.json token <token-id>` ends it.

   On a release earlier than this guide, revoke every `oidc:` viewer here. To let
   them return later, run `allow` for each, with `--scope` for whoever had a grant
   of their own.
3. **Turn off company sign-in in the front.** Edit `/etc/jig/front.json`, remove
   `hubAuthSocketPath`, and run `sudo systemctl restart jig-front.service`. From
   then on the front passes on no `/auth/*` request and no session cookie, so
   every browser session is cut off, and the **Sign in with your company** button
   disappears from the dashboard. Company sign-in is not off yet: the Hub keeps
   the sessions, and the tokens made in them go on, until step 4.
4. **Remove `oidc` from the Hub.** Edit `/etc/jig/hub.json` and make all three
   changes. With `oidc` alone removed the Hub starts, and sign-in is off. With any
   other part of them it does not start, and then it has ended nothing:
   - Remove the `oidc` object.
   - Remove `listeners.auth`.
   - Change `"authMode": "both"` back to `"authMode": "front"`.

   Then run `sudo systemctl restart jig-hub.service`. This start ends the
   sessions and tokens of step 2. The Hub now has no `auth` listener, and no
   group gives anybody anything. Instead of steps 3 and 4 you can run
   [the commands in the installer's guide](../../tools/hub-install/README.md#turn-company-sign-in-off),
   which make both edits and restart both services.
5. **Verify that it is off.** `doctor` is not enough: without `oidc` in
   `/etc/jig/hub.json` it prints
   `warn settings: This Hub has no oidc settings: nobody signs in here.` and
   exits `0`, but it reads only that file. It says the same while the running Hub
   still has the old settings, and it never looks at `front.json`. Check all of
   these:
   - `systemctl show jig-hub.service jig-front.service -p Id -p ActiveState -p ActiveEnterTimestamp`
     shows both `active`, and started after your edits. With what `doctor` says,
     this shows that the Hub ended the sessions. The next two points are about the
     front alone.
   - `<dashboardOrigin>/company/sign-in` answers
     `{"signIn":false,"session":false}`, and `<dashboardOrigin>/auth/login`
     answers `Not found.`
   - A browser that was signed in through Okta no longer gets in by that session.
     Somebody with a `front:` grant still does, under that name.
   - The owner still gets in through the front.
   - `viewers /etc/jig/hub.json` lists no token that should have ended.
6. **Delete the client secret.** Run
   `sudo rm /var/lib/jig-hub/oidc-client-secret` (or the path that was in
   `clientSecretFile`), and delete any copy left in
   `$HOME/.jig-hub-install`, the password manager or the vault. Do this only
   after step 4: a Hub that still has `oidc` does not start without the file.
7. **Clean up in Okta.** Deactivate the app if you have not yet. If you will not
   need it again, open the **Inactive** tab under **Applications** and choose
   **Delete**, which cannot be undone, then remove any test groups or test
   accounts you no longer need.
