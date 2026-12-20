# Trusted front for a private network

The Hub believes whoever sends it the front's secret, so a browser must never
hold that secret or choose the name sent with it. This small program stands
between the two for a person on a [Tailscale](https://tailscale.com) network:
Tailscale Serve says who opened the page, and the front passes that name and
the secret to the Hub. The Hub knows nothing of Tailscale. Any other front that
sends the same [two headers](../hub/README.md#let-a-viewer-in) can replace this
one.

## Set it up

1. Run the Hub with `"authMode": "front"`, a `frontSecretFile`, and the address
   people will open as `dashboardOrigin`, for example
   `https://builder.example.ts.net:8450`.
2. Let the person in, under the sign-in name Tailscale shows for them:
   `main.js allow hub.json front:alice@example.com --scope viewer.json`.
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

4. Start the front, and point Tailscale Serve at its socket:

   ```sh
   bun --no-env-file --no-install main.js start front.json
   tailscale serve --bg --https=8450 unix:/run/user/1000/jig-front/front.sock
   ```

5. Open the address on a computer or phone that is signed in to the same
   network. `tailscale serve --https=8450 off` takes it away again.

## What it lets through

- **Who you are** comes only from `Tailscale-User-Login`, which Serve removes
  from a browser's request and sets itself. The front listens on a Unix socket
  in a directory only its own account can enter, so besides that account only
  root, which runs Tailscale, can send it this header. A tagged device or a
  visitor through Funnel has no name and gets `403`.
- **The address** must be `dashboardOrigin`, or the answer is `421`.
- **Requests:** the page's files and `POST /feed/*`. The Hub's readiness probe
  and `/mcp` are not reachable.
- **Headers:** a short list. `X-Jig-Front-Secret`, `X-Jig-Viewer`, cookies and
  `Authorization` from a browser are dropped. `Origin` and `X-Jig-Csrf` pass
  unchanged, because the Hub refuses a write without them.
- **Replies** pass as they arrive, with the Hub's own security and cache
  headers. Closing the page ends its waiting request.

The front does not decide who may see what. That is the Hub's grant, and
`revoke hub.json viewer <viewer>` ends it at once.
