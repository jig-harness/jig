---
release: patch
---

### Fixed

- A compatible subscription Claude Code CLI receives the catalog model ID
  for Jig's own pass and route defaults (`claude-sonnet-5-5` for `sonnet`),
  so a client update cannot move a route to a model nobody measured; an
  alias-only launcher, or a client whose environment or account
  `settings.json` sets a custom endpoint or provider switch (or cannot be
  read), keeps the family alias. A pinned model ID passes as written, also
  in a pass command's own `--model`, and Claude Code provider pins stay in
  place during automated CI repair. A drive compares a pass model with a
  pass command's `--model` as models, so an alias and the catalog ID it
  names count as one selection and different releases stay different.
  Claude Code's Agent tool and subagent roles keep family aliases for open
  model fields: `do-item determine_route` prints the delegation's spelling
  as `delegation_model`, which `do-item` forwards, beside the CLI's
  `runtime_model`. Codex still receives catalog IDs. **Consumer action:** none.
