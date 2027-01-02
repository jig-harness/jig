# Trusted front for a private network

The Hub believes whoever sends it the front's secret, so a browser must never
hold that secret or choose the name sent with it. This small program stands
between the two for a person on a [Tailscale](https://tailscale.com) network:
Tailscale says who opened the page, and the front passes that name and
the secret to the Hub. The Hub knows nothing of Tailscale. Any other front that
sends the same [two headers](../hub/README.md#let-a-viewer-in) can replace this
one.

Use it only on a machine where no one else has an account. The front reaches the
Hub on a loopback port, and while the Hub is down another local account could
open that port and receive the secret. Where others can sign in, keep the Hub
behind a front that proves the Hub's identity first.

The front compresses (Brotli or gzip, as the browser accepts) the page, its
script, style and font, and the lists of work: on a phone's connection that
is most of the wait. It never compresses a reply that carries a token, such
as hello's or a new access token's, because compressing a secret beside text
a stranger can choose, such as an issue title, would let the reply's length
tell of it.

There are two ways in. Behind Tailscale Serve the address is the machine's
`ts.net` name, and Tailscale brings the certificate. Under
[a name of your own](#use-a-name-of-your-own) the front serves HTTPS itself.

## Set it up with Tailscale Serve

You need a running Hub, [HTTPS turned
on](https://tailscale.com/docs/how-to/set-up-https-certificates) for the
tailnet, and the machine's name in it (`tailscale status`).

1. Run the Hub with `"authMode": "front"`, a `frontSecretFile`, and the address
   people will open as `dashboardOrigin`, for example
   `https://builder.example.ts.net:8450`.
2. Let the person in with the Hub's
   [`allow` command and scope file](../hub/README.md#let-a-viewer-in), as
   `front:` and the sign-in name Tailscale shows for them, for example
   `front:alice@example.com`. To see which host runs an attempt, a result that
   waits for approval and the pull request it became, the scope needs
   `"fleetScope": "all"` and the capability `health.read` or `fleet.read`.
   `work.operate` beside `work.read` adds the Stop and Hold buttons.
3. Write `front.json`. `frontSecretFile` is the Hub's file or a copy of it. Only
   the account that runs the front may read it.

   ```json
   {
     "hubUrl": "http://127.0.0.1:8082",
     "dashboardOrigin": "https://builder.example.ts.net:8450",
     "frontSecretFile": "/run/secrets/hub-front-secret",
     "socketPath": "/run/user/1000/jig-front/front.sock"
   }
   ```

4. Start the front from its own installed directory, and point Tailscale Serve
   at its socket. Serve accepts a socket only from root:

   ```sh
   bun --no-env-file --no-install main.js start front.json
   sudo tailscale serve --bg --https=8450 unix:/run/user/1000/jig-front/front.sock
   ```

5. Open the address on another computer or phone that is signed in to the same
   network. `sudo tailscale serve --https=8450 off` takes it away again.

## Use a name of your own

The dashboard opens at a name in a domain you own, such as
`https://hub.example.com:8450`, still only for devices on your tailnet. The
front listens on the machine's tailnet address and asks the local Tailscale who
is connecting. Nothing has to be reachable from the internet, and Tailscale
Serve is not involved. This way needs Linux, where Tailscale keeps its local
socket at `/run/tailscale/tailscaled.sock`.

1. Point the name at the machine's tailnet address (`tailscale ip -4`) with an
   `A` record. Anyone can look that address up, but only your tailnet reaches
   it. The name itself also becomes public, in the logs every certificate
   authority keeps.
2. Get the certificate. The front reads two files and does not care who writes
   them. [lego](https://go-acme.github.io/lego/) is one way: a single program
   (version 5 or newer, since version 4 takes other commands) that proves the name is yours through a temporary DNS record, so it opens no
   port and needs no root. Give it a DNS token that can only change this one
   zone, in a file only your account can read. With
   [Cloudflare](https://go-acme.github.io/lego/dns/cloudflare/) that is an API
   token with `Zone: Read` and `DNS: Edit` for the zone; `lego dnshelp` lists
   what other providers need.

   ```sh
   CF_DNS_API_TOKEN_FILE="$HOME/.config/jig-front/dns-token" \
     lego run --accept-tos --email alice@example.com \
     --path "$HOME/.local/share/lego" --dns cloudflare --domains hub.example.com
   ```

3. Run the same command every day, for example from a systemd timer. It renews
   the certificate when about a third of its life is left and does nothing
   before that. The front looks at the files every minute and uses a new
   certificate for new connections, without a restart.
4. Write `front.json`. All fields are required, and `socketPath` is not one of
   them. The port in `dashboardOrigin` is the port the front listens on, 443
   when there is none. Ports below 1024 usually need root, and a port that
   another program or Tailscale Serve uses on this address is taken.

   ```json
   {
     "hubUrl": "http://127.0.0.1:8082",
     "dashboardOrigin": "https://hub.example.com:8450",
     "frontSecretFile": "/run/secrets/hub-front-secret",
     "listenAddress": "100.64.0.7",
     "certificateFile": "/home/alice/.local/share/lego/certificates/hub.example.com.crt",
     "keyFile": "/home/alice/.local/share/lego/certificates/hub.example.com.key",
     "tailscaleSocket": "/run/tailscale/tailscaled.sock"
   }
   ```

5. Give the Hub the same `dashboardOrigin`, restart it, and start the front with
   the same command as above. Let a service manager start it again when it
   fails: after a reboot it refuses to start until Tailscale runs.

The front says what is wrong with a certificate that is missing, expired, for
another name or without its key, and does not start with it. When that happens
while it runs, it writes the reason to its log once and keeps the last good
certificate. One that runs out is served on, and the browser warns.

Each open dashboard tab holds one connection, and a browser opens about six to
one address. With more tabs than that, the last ones wait. Tailscale Serve does
not have this limit.

**To move from one address to the other,** change `dashboardOrigin` in the Hub's
file, change `front.json` to the fields of the other way, and restart both. The
viewers you allowed stay allowed. What a browser remembers for the old address,
such as the theme, does not move.

## What the page shows

Work lists every open issue and pull request of the viewer's repositories, and
Merge the pull requests that can merge or are being checked. Both change by
themselves. An issue shows how far it is:

| Step | What happens |
| --- | --- |
| Offered | The Hub offers the issue to a host. |
| Running | A host works on it. **Stop attempt** and **Hold** ask the host to end the attempt. The row says `Stop requested` until the host confirms it or its lease ends, and `Stopped` after that. |
| Approval | Shown only while a result waits for the owner of the host (a pickup, repair round or follow-up that changes a protected path). Work lists the protected paths with a **Publish** button, and the row shows the command that publishes it on that host. |
| Draft PR | The pull request is open, with a link to it. |

While the page has no connection, for example after the computer slept, it dims
what it last knew and says from when that is. It connects again by itself.

## What it lets through

- **Who you are, behind Serve,** comes only from `Tailscale-User-Login`, which
  Serve removes from a browser's request and sets itself. The front listens on a Unix socket
  in a directory only its own account can enter and no other can replace, so besides that account only
  root, which runs Tailscale, can send it this header. A tagged device or a
  visitor through Funnel has no name and gets `403`. Serve also writes the
  address a request came from into `X-Forwarded-For`, over anything a browser put
  there. The front reads it only to refuse the machine it runs on, and a request
  without exactly one proper address there gets `403`. So let Serve speak to the
  socket directly, with no other proxy between the two.
- **Who you are, under your own name,** comes only from what Tailscale answers
  about the connecting address and port. No header counts. The front asks for
  every request, so a device you remove, tag or sign in as someone else loses
  its open connections too, and an address that moves to another device does not
  take a connection along. A request the Hub already holds can run for up to 45
  seconds more. A tagged device, an unknown address, an error or no answer
  within two seconds gets `403`.
- **The machine the front runs on** gets `403` either way, because Tailscale
  can't tell its accounts apart. So does a device that comes through that
  machine, such as over an SSH tunnel. Open the dashboard from another device
  that is on the tailnet itself. On that device, every account and program counts
  as the person it is signed in as. The front knows the machine by the addresses
  of its network interfaces. So run it in the machine's own network, not in a
  container with a network of its own, and run Tailscale with its network
  interface, not in userspace networking mode. A service unit with
  `RestrictAddressFamilies` must allow `AF_NETLINK`: without it the front can't
  read those addresses, so everybody gets `403` and its log says why.
- **A [sign-in to Jira](../hub/README.md#signing-in-to-jira) whose browser runs on
  that machine** doesn't finish by itself, because its last page gets the same
  `403`. Copy that page's address and paste it into the waiting command.
- **The address** must be `dashboardOrigin`, or the answer is `421`.
- **Requests:** the page's files, `POST /feed/*`,
  [the answer to a consent at Atlassian](#the-answer-to-a-consent-at-atlassian),
  and the [company sign-in](#sign-in-with-your-company) when it is on. The Hub's
  readiness probe and `/mcp` are not reachable.
- **Signing in to GitHub:** with `githubAppClientId` in `front.json`, the
  client ID of the Hub's GitHub App, the page can
  [sign the person in through the App](#sign-in-to-github-through-the-hubs-app).
  GitHub answers its two sign-in addresses to no web page, so the front passes
  `POST /github/device/code` and `POST /github/access-token` on to
  `https://github.com`, only for a person it knows and from `dashboardOrigin`.
  It names the App itself, passes only the flow's fields both ways, and keeps
  and logs nothing. `GET /github/app` tells the page whether to offer it. The Hub never sees these requests.
- **Headers:** a short list. `X-Jig-Front-Secret`, `X-Jig-Viewer`, cookies and
  `Authorization` from a browser are dropped; only the company sign-in's own two
  cookies pass, to the Hub's `auth` listener. `Origin` and `X-Jig-Csrf` pass
  unchanged, because the Hub refuses a write without them.
- **Replies** pass as they arrive, with the Hub's own security and cache
  headers. Closing the page ends its waiting request.

## Sign in with your company

Where the Hub knows the
[company's identity provider](../hub/README.md#people-of-the-companys-identity-provider),
the page can offer "Sign in with your company": on the account page, and to
somebody whom the private network lets in but the Hub gives no access. The
owner keeps the way in described above.

1. Give the Hub `"authMode": "both"`, the `oidc` settings, and an `auth`
   listener on a Unix socket beside the `feed` one:
   `"auth": { "path": "/run/user/1000/jig-hub/auth.sock" }`.
2. In `front.json`, add that path as `hubAuthSocketPath`. `dashboardOrigin`
   must be HTTPS. The socket's directory must be private to the account that
   runs both.
3. Restart the Hub, then the front.

[The installer](../../tools/hub-install/README.md#sign-in-with-your-company)
does this with `--oidc-file`. For Okta setup, see
[Connect Okta](../../docs/runbooks/connect-okta.md).
[Turning it off](../hub/README.md#turn-company-sign-in-off) takes both files back.

- **One identity per request.** `/auth/login`, `/auth/callback` and every
  request that carries a company session go to the `auth` listener with those
  cookies, and without the front's secret or the name it verified. All other
  requests go to `feed` with that name and no cookie.
- **The private network still decides who gets through.** The front asks who is
  connecting first, also for a request with a session.
- **A limit per person.** Each person of the private network can begin ten
  sign-ins in ten minutes, and complete as many. The next gets `429` and the
  time to wait. Nobody else is held up.
- **Signing out** ends the session here. The company's own sign-in stays open in
  the browser, so signing in again may ask for no password; the page says so.

## Sign in to GitHub through the Hub's App

A person can sign in to GitHub on the account page instead of making and
pasting a token. GitHub's device flow shows a code to enter at
`github.com/login/device`; the page then holds a token that acts as the person,
limited to what both the person and the App may do, and a refresh token that
renews it before it ends after eight hours. Both stay in the browser and are
kept like a pasted token: encrypted while local unlock is on, and as they are
while it is off, which is how a desktop starts. Neither the Hub nor the host ever holds
them. When the person revokes the App's access on GitHub, or the refresh token
ends, every act stops and asks to sign in again; no other token stands in.

A phone is not offered the sign-in. Its credential must not be able to merge,
and the App's token has every permission of the App, so a phone keeps using a
pasted token without access to repository contents.

The owner sets it up once:

1. In the settings of the App the Hub already uses, turn on **Enable Device
   Flow**, and keep **Expire user authorization tokens** on. The App needs
   Issues *read and write*, and Pull requests *read and write* for answers on
   pull requests.
2. Add `"githubAppClientId": "<the App's client ID>"` to `front.json` and restart
   the front. The client ID is public; the App's private key stays where it is.

Without it the page offers the pasted token only, which keeps working.

The front does not decide who may see what. That is the Hub's grant, and
`revoke hub.json viewer <viewer>` ends it at once.

## The answer to a consent at Atlassian

`/sources/jira/callback` is the one address that brings the Hub's `feed`
listener a query. It is where Atlassian sends the browser after
[a consent](../hub/README.md#signing-in-to-jira). The front passes on `state`,
`code` and `error`, each once and bounded in length, with the name it verified,
and drops every other field. It logs none of them. No setting turns this on: the
Hub refuses an answer that no command waits for.
