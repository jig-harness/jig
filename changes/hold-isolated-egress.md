---
release:
  harness: patch
---

### Security

- Hold a managed agent's model connections to the host they were admitted
  for. A provider that serves many services behind one shared front routes a
  request by the name inside the encryption, so a tunnel to an allowed host
  could reach another service there. The harness now ends the encryption
  itself, with a certificate made for the run that only the agent's client
  trusts, passes a request on only when its TLS name and its `Host` or
  `:authority` name that host, on reused connections too, and asks the host
  anew, checking its certificate. A request's body is always marked off as one,
  so it cannot pass for a further request. Of upgrades only WebSocket passes. This applies to Claude Code,
  OpenCode's listed hosts and Antigravity; Codex's way admits no tunnel. A
  client that pins its provider's certificate cannot run managed.
  **Consumer action:** none.
