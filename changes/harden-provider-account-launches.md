---
release: minor
---

The dispatcher launches on provider accounts: a host's own key with Anthropic or OpenRouter on Claude Code, or with OpenAI on Codex, within the account's spend cap and the repository's provider allow list.

### Added

- A provider account is admitted for the harness and provider pairs the dispatcher knows how to authenticate: `anthropic` and `openrouter` on `claude-code`, `openai` on `codex`. OpenRouter's key reaches Claude Code as a bearer token in `ANTHROPIC_AUTH_TOKEN`, with `ANTHROPIC_API_KEY` empty. Any other pair loads and is reported on every run as configured and not admitted, naming the pair, and a provider account runs headless stages only, never an interactive session ([provider accounts](../plugin/CONFIGURATION.md#provider-accounts)). **Consumer action:** none.

### Changed

- **Breaking:** Every launch, a subscription account's included, starts with nothing of the routing namespace of the host's environment: variables named `ANTHROPIC_…`, `OPENAI_…`, `AZURE_OPENAI_…`, `CLAUDE_CODE_USE_…`, `CLAUDE_CODE_SKIP_…` and `CODEX_…`, `CLAUDE_CODE_OAUTH_TOKEN` and `AWS_BEARER_TOKEN_BEDROCK` are removed whatever their letter case and whatever `process.env_keep` keeps, so a host's `ANTHROPIC_BASE_URL` or auth token can no longer send a repository's code to a provider its allow list does not name. **Consumer action:** required at machine. A host that routes its subscription passes through such a variable sets it in the account's `config_dir` (Claude Code's `settings.json` `env`), or lists a provider account for that endpoint instead. **Detect:** `text:ANTHROPIC_BASE_URL`, `text:CLAUDE_CODE_USE_BEDROCK`.
- **Breaking:** `credential_env` refuses a name the process runtime never passes on (`PATH`, `NODE_OPTIONS`, `BUN_OPTIONS`, `ENV`, `BASH_ENV`, `LD_` and `DYLD_` variables, a vendor credential or directory, `CODEX_` variables) and a routing variable, since a launch's wrapper runs with those variables. **Consumer action:** required at machine. Remove such a name from `credential_env` in `~/.jig/dispatch.yaml`; the file does not load until then.
- A provider account's credential command runs once per launch, in the launch's wrapper; the tick no longer runs it, since the account's identity is derived from its reference. A refused credential starts nothing, gives the launch's reservation back and holds the account. **Consumer action:** none.

### Security

- A stage's standard output and error are redacted for the launch's credential as they stream, before they reach the terminal or the output spool and before the wrapper keeps any part of them, so a credential cut across two reads or across a kept part's edge is replaced whole. **Consumer action:** none.
- What the harness kept of a provider account's sessions in its `config_dir` (transcripts, file snapshots, debug logs) is removed once the launch's exit is recorded, and each tick removes those directories from every provider account no launch holds a stage on, so a launch whose wrapper died leaves nothing past the first tick that finds its account idle. Only a `config_dir` Jig marked as its own is touched: the wrapper writes `.jig-provider-account` there before the account's first stage, and only when the directory is absent or empty, so a person's `~/.claude` named as a provider account's directory keeps every session. **Consumer action:** none.
- A provider launch's wrapper whose machine file does not read starts nothing, since the names no pass may carry are then unknown. When the file reads, every environment it builds removes both the `credential_env` names the launch recorded when it was admitted and the names the current file supplies, so a newly configured credential variable cannot reach an already-admitted pass. **Consumer action:** none.
- The exact secrets a process remembers for masking are scoped to the launch that remembered them, forgotten when it closes, and bounded at 256 per process. **Consumer action:** none.
