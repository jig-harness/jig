---
release: minor
---

### Added

- Admit `anthropic-messages` (Claude Code) and `openai-responses` (Codex)
  compatible provider profiles in `jig dispatch`, routing guarded launches
  through an ephemeral per-launch loopback forwarder that enforces each
  account's allowed hosts across redirects (`plugin/dispatch/lib/provider-forwarder.ts`).
  The forwarder answers HTTP 504 when a provider sends no response headers
  within 10 minutes.
  Profiles whose harness lacks a redirect-guarded request path remain held
  with the reason reported. **Consumer action:** none.

### Security

- Refuse HTTP provider redirects (`301`, `302`, `303`, `307`, `308`, and
  unexpected `3xx` `Location` responses) to hosts outside the account's
  allowed hosts, to different ports, carrying URL credentials, or
  downgrading HTTPS to HTTP on guarded provider launches (`claude-code`,
  `opencode`, and Codex `openai-responses` profiles), so neither the request
  body nor the credential reaches an unapproved redirect target. Hold Claude
  Code compatible profiles whose `settings.json` sets `env.ANTHROPIC_BASE_URL`
  so account settings cannot bypass the forwarder. **Consumer action:** none.
