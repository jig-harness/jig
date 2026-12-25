# Provider accounts and an agent-harness interface: design

**What problem this solves.** The [dispatcher](../GLOSSARY.md) bills every
launch to a subscription account and runs every stage on Claude Code or
Codex. A host that holds its own key with a model provider cannot have the
dispatcher use it. Launch environments remove the vendors' credential variables, and a
provider's own key never reaches a pass. A Claude
account's identity is a login email. A provider's refusal is read as a
subscription [wall](../GLOSSARY.md): a 429 parks the account for an hour as an
unknown wall, and a 402 is a plain pass failure that is tried again on the
next tick. Model identifiers are a closed list. Nothing records what a pass
cost, and the choice of agent is a two-value type spread through the code.
With this built, a host lists provider accounts beside its subscriptions. Each
has a reference to its credential, a [spend cap](../GLOSSARY.md) when it is metered, and a
provider the repository allows. Every pass's cost is in a ledger, a 429 is
waited out and a 402 parks one account with one need. A model outside the
known families is routed by configuration alone, and a third
[agent harness](../GLOSSARY.md) is one implementation behind an interface.

This is the design of [plan.md](plan.md) item 59, decided in
[ADR-0026](../docs/adr/ADR-0026-the-agent-harness-is-an-interface.md) (the
agent-harness interface) and the amendment of
[ADR-0021](../docs/adr/ADR-0021-outbound-calls-are-governed.md) that brings
model providers under the rule for outbound calls. How a provider's limits,
failures and costs are governed is in
[outbound-calls.md § Model providers](outbound-calls.md#model-providers); this
page holds the account schema and everything else the build steps read.
The harness interface is built, with Claude Code and Codex behind it and
OpenCode as the opt-in [trial](#the-harness-trial) harness
(`plugin/shared/agent-harness/`). The account kind, the credential command, the identity forms and the
provider allow list are built, the list applying to launches. Provider
accounts are admitted for the built-in harness and provider pairs the
routing table names
(`packages/harness/src/shared/machine-file/provider-environment.ts`) and for
the compatible provider profiles (`anthropic-messages` on `claude-code` and
`openai-responses` on `codex`) whose harness request path has a redirect
guard; a profile whose harness has no redirect-guarded request path stays
held, and any other pair is reported as configured and not admitted.
On `main`, the hosted Hub enforces the spend cap at launch admission
(`packages/hub/src/storage/launch-spend.ts`, with caps from
`packages/hub/src/program/spend-caps.ts`), and the host dispatcher refuses a
metered launch the Hub cannot cap
(`packages/dispatcher/src/host/attempt-route.ts`). The harness writes one
usage file per attempt (`packages/harness/src/attempt-usage.ts`): its
uncached, cache-written and cache-read input and its output, by model and
stage; the dispatcher reports it in the work result
(`packages/dispatcher/src/host/usage.ts`), the Hub keeps its token lines
(`packages/hub/src/storage/measurement/report.ts`), and the Hub prices them
for the cap (`packages/hub/src/storage/result.ts`). The 402, 429 and 401
policies are built in `plugin/shared/outbound/provider-refusal.ts` and read
by the drive and harness
(`packages/harness/src/skills/drive-pr/lib/quota/provider.ts`,
`packages/harness/src/skills/drive-pr/lib/driver/pass-provider-wall.ts`,
`packages/harness/src/shared/outbound/provider-transport.ts`). The read of an
OpenCode Go account's [usage windows](#usage-windows) before each launch is
built in `packages/harness/src/shared/outbound/opencode-go-usage.ts`, called
through `packages/harness/src/opencode.ts` by
`packages/harness/src/isolation.ts`, which refuses a launch when a window is
rate-limited or the credential is refused.

What left with the standalone dispatcher (`plugin/dispatch/` in `v0.442.5`):
its launch wrapper's admission against the local budget record
(`provider-spend.ts`), the pass's cost on that record and the cost ledger
(`provider-pass-end.ts`), the parking of an account on a provider refusal
(`provider-park.ts`), the gate that persisted OpenCode Go readings and parked
the account (`provider-launch.ts`, `usage-windows.ts`), and the per-pass
usage row with the subagents' share by role (`pass-usage.ts`).
`packages/harness/src/shared/outbound/provider-budget.ts` and
`provider-cost.ts` keep the budget-record and ledger functions. No agent
launch on `main` writes to that record; a procedure replay still does: each
attempt reserves its charge in `provider_pass` under the account's daily cap
and settles it there (`tools/procedures/spend.ts`). `jig budget` reports
those rows, the rows the retired dispatcher wrote, and the usage-window
readings that dispatcher kept; nothing on `main` adds readings to that
store. The host dispatcher keeps its own usage-window readings for 31 days
in its state directory (`packages/dispatcher/src/host/account-budgets.ts`),
and `jig budget` does not read them.
The rest is not built yet: the allow list's reach over the measurement's replays
and a minimum length beyond 8 characters are not enforced; the
per-run ceiling is not handed to the harness as its own limit, and a pass
over it raises no need; Codex's provider refusals inside a drive's pass are
not read by the drive; the low-quota forecast of a cap is not raised; and
refusing a route whose model the account's `models` lacks is not enforced.
OpenCode keeps its sessions in a database. Jig reads usage and refusals
from the events an OpenCode launch prints. A refusal read from a drive's
events parks the account when the drive exits with a failure. Jig does not
read the usage windows of a flat-rate plan other than OpenCode Go.
For metered OpenCode passes, Jig settles costs reported by completed steps
and estimates unpriced usage when configured model rates cover it. When
usage may be incomplete or some usage cannot be priced, the ledger marks
the total unknown and retains any known amount. The budget keeps the
reservation alongside that amount. A Claude Code or Codex pass that more
than one model ran is priced model by model from the configured rates,
and its cost is unknown when one of them has none. Each of a launch's cost
writes is keyed by the launch, so a failed one is tried again without
counting the pass twice.

## How it works

### What an account is

The machine's dispatch file (`~/.jig/dispatch.yaml`, documented in the
[configuration reference](../plugin/CONFIGURATION.md)) lists the accounts the
dispatcher may bill. An entry today has the keys `name`, `vendor`,
`config_dir`, `identity`, `max_per_account` and `stages`. Its `vendor` is
`claude` or `codex`, and it names both the program that runs and the company
that bills.

An entry gains a **kind**:

- **`subscription`** (the default, so every entry that exists keeps its
  meaning). A flat fee, a vendor's usage limits and a login kept in
  `config_dir`. Nothing about it changes except that its vendor is now checked
  against a repository's [provider allow list](#the-provider-allow-list).
- **`provider`**. Pay-per-use against a model provider with the host's own
  key.

A `provider` entry has these keys. A key not listed is refused, as every
unknown key in the file is.

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `name` | as today | required | The account's name; unique, as today |
| `kind` | `provider` | required for this kind | |
| `harness` | a registered harness (`claude-code`, `codex`, `opencode`) | required | The agent harness the account's passes run in |
| `provider` | lowercase name, `^[a-z][a-z0-9-]*$` | required | The provider the account bills, spelled as a repository's allow list spells it (`openrouter`, `gemini`, `anthropic`) |
| `base_url` | an `https://` URL | the harness's own default, allowed only for `anthropic` on `claude-code` and `openai` on `codex`; otherwise required, and always on `opencode`, whose launch is [pinned](#the-provider-pin) to it | Where the harness sends its requests. A non-HTTPS URL is refused, except a loopback address. The path carries no percent escape and no credential-shaped value, so a URL whose path does is refused. The host must be one the provider's profile names, or be named in the machine file's `provider_hosts` for that provider. Guarded launches (`claude-code`, `opencode`, and Codex `openai-responses` profiles) route requests through an ephemeral per-launch loopback forwarder that refuses redirects to hosts outside the allowed list ([the routing environment](#the-routing-environment)); any compatible profile whose harness lacks that request path stays held out of admission. A loopback or private-network address is admitted only when the machine file names it for the account |
| `credential` | a [credential reference](#the-credential-reference) | required | Never the credential itself |
| `billing` | `pay-per-token` or `flat-rate` | `pay-per-token` | A `flat-rate` plan has no `spend_cap`: its own usage windows bound it, through the account's wall and `max_per_account` |
| `spend_cap.daily` | decimal US dollars, as a string | required for `pay-per-token` | The day's [spend cap](#the-spend-cap) |
| `spend_cap.per_run` | decimal US dollars, as a string | none | The ceiling of one pass |
| `spend_cap.timezone` | a time zone name such as `Europe/Amsterdam` | `UTC` | Where the day starts |
| `model` | string | none | Optional model for dispatched passes. For OpenCode, use `<provider>/<model>` with an optional `#<variant>`, matching the account’s provider. |
| `context_window` | positive integer | none | Optional context window in tokens for the required `model`, for harnesses with a context-window override (`claude-code`). It is exported as `CLAUDE_CODE_MAX_CONTEXT_TOKENS` (with `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` when `model` carries `[1m]` and the window is under 1,000,000) so gateway model IDs compact at their real window. A pass selecting a different model is refused. Ambient host values are stripped from every launch. |
| `models` | list of `{id, price}` | none: any model the harness accepts | The models the account may run. Planned: a launch whose route names a model outside a given list is refused with that reason; today a pass on another model is priced only by its own entry and otherwise counts at its reservation. Where the provider reports no cost, `price.input` and `price.output` give what each costs in dollars per million tokens |
| `config_dir` | absolute path | `~/.local/state/jig/harness/<name>` | The directory the harness runs with: its own state, and none of the host's configuration of that harness |
| `max_per_account` | whole number | 2 | Slots, as today |
| `stages` | subset of `pickup`, `rearm`, `followup`, `steward` | as today | The stages the account may serve |

`vendor` and `identity` are not keys of a `provider` entry: the provider is
named by `provider`, and the identity is [derived](#the-identity-of-each-kind-of-account),
never configured. The existing uniqueness rules hold, and `config_dir` is
unique across every account of both kinds, so a provider account cannot share
a subscription account's directory.

A **subscription** entry may also name a `harness`, for a plan whose login a
third-party harness may use (see [the trial](#the-harness-trial)). It defaults
to the harness of the vendor's own program. The loader refuses a Claude
subscription (`vendor: claude`) with any harness but `claude-code`, so a Claude
Pro or Max login never reaches another harness; no entry carries a Google
consumer login at all. OpenCode has no subscription entry: it reaches many
providers, with logins of its own, so it runs only under a provider account,
whose launch [pins](#the-provider-pin) its provider.

The stages are the dispatcher's launch stages: `pickup` (a `do-item` pass),
`rearm` (a drive-pr pass), `followup` and `steward`. The routing rows, the
harness profiles and the ledger's operations use these names.

The example below puts a flat-rate plan beside a subscription, run in
OpenCode, and a metered key run in Claude Code:

```yaml
credential_command: [op, read, --no-newline]   # see the credential reference
accounts:
  - name: work                       # a subscription account, unchanged
    vendor: claude
    identity: me@example.com
    config_dir: ~/.claude
  - name: eu-trial
    kind: provider
    harness: opencode
    provider: melious
    base_url: https://api.melious.ai/v1
    credential: op://Jig/eu-trial/credential
    billing: flat-rate
    stages: [rearm]
  - name: router
    kind: provider
    harness: claude-code
    provider: openrouter
    base_url: https://openrouter.ai/api
    credential: op://Jig/router/credential
    spend_cap: {daily: "20.00", per_run: "2.50"}
    models:
      - id: some-model
        price: {input: "3.00", output: "15.00"}
    stages: [rearm]
```

A launch on a provider account carries that account's credential and no
other, routed as [the routing environment](#the-routing-environment) says.

### The routing environment

Where a pass sends its requests, and how it authenticates, is set by
variables a host's own shell may also set for a person's sessions
(`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_BASE_URL`, Claude
Code's cloud switches). Copied into a launch, they would let an account pass
the allow list as one provider and send a repository's code to another. So
these variables are the dispatcher's alone.

**The invariant.** Every variable in a launch's **routing namespace** was
put there by the dispatcher's routing table, never copied from the host. The
namespace is every name under a vendor's prefix (`ANTHROPIC_`, `OPENAI_`,
`AZURE_OPENAI_`, `CLAUDE_CODE_USE_`, `CLAUDE_CODE_SKIP_`, and `CODEX_` and
`OPENCODE_`, which go with Codex's and OpenCode's session markers), the login and cloud keys outside them
(`CLAUDE_CODE_OAUTH_TOKEN`, `AWS_BEARER_TOKEN_BEDROCK`) and Jig's own launch
variables. Each removal matches a name whatever its letter case, so a
mixed-case spelling that survives on a case-insensitive platform survives
for neither kind of account, and `process.env_keep` cannot keep one.

- **A subscription account's launch** carries nothing of the namespace and
  adds only its configuration directory. Its harness reaches the vendor's
  own endpoint with the login in that directory, which is what the allow
  list admitted. What the harness reads from that directory itself (Claude
  Code's `settings.json` `env` block, Codex's `config.toml` providers) is the
  host's own declaration for the account, and Jig does not read it.
- **A provider account's launch** also removes every other provider's key
  (`GEMINI_API_KEY`, `OPENROUTER_API_KEY` and the like), then adds what the
  routing table gives its harness and provider: the credential under the
  variable that pair authenticates with, the variables the pair needs empty,
  the base URL and the account's identity.

**Provider accounts without a base URL.** Before admitting a Claude Code
account for Anthropic or a Codex account for OpenAI with no `base_url`, Jig
reads the harness settings in that account's configuration directory.
For Claude Code, an `env.ANTHROPIC_BASE_URL` entry in `settings.json` holds
the account, even when the URL names an allowed host. The settings-selected
route has no cross-host redirect guard. Selecting a different provider
through a cloud switch also holds the account.
For Codex, Jig checks the `config.toml` endpoint overrides and the selected
provider's inference and model catalog URLs. A custom provider needs an
explicit endpoint and a legacy `profile` selector holds the account. An
unused provider definition does not affect the check. Codex loads its account
`.env` at startup, and older versions use `OPENAI_BASE_URL` from that
environment for inference. An assignment to it holds the account. Configure
the endpoint in `config.toml` so Jig can verify it.

A missing settings file leaves the harness default available. An unreadable
or malformed file or an endpoint that fails the machine file's URL and host
rules holds the account. The same provider host list and `provider_hosts`
entries apply as for an explicit `base_url`. The held reason names the
setting without showing its value.

**Built-in Codex OpenAI with a base URL.** An explicit account `base_url`
holds this account at admission. The built-in route uses WebSocket upgrades
and has no cross-host redirect guard. The hold reason names the route and
setting without showing the URL.

| Harness | Provider | Credential | Emptied | Base URL |
| --- | --- | --- | --- | --- |
| `claude-code` | `anthropic` | `ANTHROPIC_API_KEY` | none | `ANTHROPIC_BASE_URL` |
| `claude-code` | `openrouter` | `ANTHROPIC_AUTH_TOKEN`, sent as a bearer token | `ANTHROPIC_API_KEY`, so no other key is preferred | `ANTHROPIC_BASE_URL` |
| `codex` | `openai` | `OPENAI_API_KEY` | none | `OPENAI_BASE_URL` |
| `opencode` | `melious` | `MELIOUS_API_KEY` | none | the provider pin |
| `opencode` | `opencode-go` | `OPENCODE_API_KEY` | none | the provider pin |
| `opencode` | `openrouter` | `OPENROUTER_API_KEY` | none | the provider pin |

Machine-file [provider profiles](https://github.com/jig-harness/jig/blob/main/plugin/CONFIGURATION.md#compatible-provider-profiles)
extend this table for compatible endpoints. A profile binds a new provider
name to one protocol, one harness credential variable, and a list of pinned
hosts. Claude Code uses `anthropic-messages` with the same bearer route as
OpenRouter. Codex uses `openai-responses` with a dedicated Responses adapter in the account directory and
`OPENAI_API_KEY` as its credential variable. For example, OpenScale exposes Messages at
`https://api.openscale.so/anthropic` and Responses at
`https://api.openscale.so/v1`. Every profile account names its base URL
explicitly and goes through the existing URL checks. The repository's
allow list matches the profile name. The launch record carries the protocol and allowed hosts
so the wrapper can check them against the machine configuration before
resolving the credential. Both `anthropic-messages` (on `claude-code`) and
`openai-responses` (on `codex`) are admitted because Jig routes their
launches through its per-launch redirect-refusing loopback forwarder, so the
profile's `allowed_hosts` pin governs every request and redirect hop. Any
compatible profile whose harness has no redirect-guarded request path stays
configured, not admitted.

A pair without a built-in route or a matching profile is held out of
admission. OpenCode's built-in routes continue to use its provider pin.

<a id="the-provider-pin"></a>**The provider pin.** A harness that is a
vendor's own program reaches that vendor; OpenCode 2.x (`>= 2.4.4`) reaches
any provider its catalog or a configuration file names, and a checkout's
`opencode.json` can add a provider or send one to another endpoint. In
OpenCode 2.x, `policies` evaluate earliest-loaded-wins (`global` before a
repository's `opencode.json` before `OPENCODE_CONFIG_CONTENT`), while
regular settings evaluate last-wins. So an OpenCode launch splits its pin
across both layers:

1. Before the stage starts, the wrapper atomically materializes global
   `policies` in `$XDG_CONFIG_HOME/opencode/opencode.json` (`provider.use`
   deny `*` then allow `<provider>`, and `plugin.use` deny `*`), outranking
   any repository `opencode.json` so no other provider (including Claude or
   Google consumer sign-ins) and no plugin can run.
2. The launch environment carries native V2 settings in
   `OPENCODE_CONFIG_CONTENT` (`providers.<provider>.settings.baseURL`,
   `share: "disabled"`, `update: "disable"`), outranking any repository
   endpoint override.

Every pass runs with `--standalone --archived` so it spawns a private
server honoring that launch's environment and pin rather than attaching to
a shared background service. Every other `OPENCODE_…` variable the host
sets (its configuration file, directory, inline configuration or logins) is
removed with OpenCode's session markers. Headless launches also supply
definite tool permissions and disable web search in the inline settings,
and deny the tools that would ask for input (`websearch`, `webfetch`,
`question`) in the account's global policy file, the layer that outranks a
repository's or inline configuration's rules.
The [configuration reference](https://github.com/jig-harness/jig/blob/main/plugin/CONFIGURATION.md#provider-accounts)
describes the tools available to a pass.

**Where OpenCode keeps its state.** OpenCode reads its configuration,
logins, sessions and caches from the XDG base directories, so a launch puts
each (`XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`,
`XDG_CACHE_HOME`) beneath the account's `config_dir`, as `config`, `data`,
`state` and `cache`. The account's settings and its warm dependency cache
stay across passes, which spares each pass the install a cold start runs,
and the host's own OpenCode directories are never read. OpenCode 2.x stores
saved logins in SQLite (`opencode.db`) rather than `auth.json`, so
environment-variable credentials (`OPENCODE_API_KEY`, `MELIOUS_API_KEY`,
`OPENROUTER_API_KEY`) are the canonical V2 mechanism, with `auth.json` kept
only as a legacy pre-migration fallback. The pass's other programs read
their XDG directories there too, so the launch points `gh` (`GH_CONFIG_DIR`),
`mise` (`MISE_CONFIG_DIR`, `MISE_DATA_DIR`, `MISE_STATE_DIR`,
`MISE_CACHE_DIR`) and, where the host keeps its global Git configuration
only in its XDG file, `git` (`GIT_CONFIG_GLOBAL`) back at the host's.
Before each launch the wrapper copies Git's default ignore and attributes
files (`git/ignore`, `git/attributes`) from the host's XDG configuration
directory into the account's, and removes a copy the host no longer has, so
the pass's Git honours them while the rest of the host's XDG configuration
stays out of the pass; a host that names its own files in
`core.excludesFile` or `core.attributesFile` keeps them, since Git then
reads those. `OPENCODE_DISABLE_CLAUDE_CODE_PROMPT=1` is set so the
host's `~/.claude/CLAUDE.md` (still read via `global.home`) never leaks to
the provider; in OpenCode 2.x this skips all `CLAUDE.md` files (including
repository `CLAUDE.md` files where no `AGENTS.md` sits beside them), while
`AGENTS.md` and skills stay read. A launch also removes `PWD`, which
OpenCode would read in place of the worktree `current_dir()` it starts in.

**OpenCode models and skills.** For a dispatched drive, an explicit
`--pass-model` takes precedence over the pass command's own `-m` or
`--model`. Jig can set the command's model from the account's `model`.
Without one, the drive uses the standard model configured for the rearm
stage or the repository when it matches the account's provider. Pickup,
follow-up and steward launches can use the account model when their routing
has no model for the selected provider. When OpenCode's usage events omit
the model, the spend record keeps the model Jig passed to OpenCode.

The wrapper refreshes the installed Jig skill definitions beneath
`config/opencode/skills` in the claimed account directory before launch.
OpenCode discovers names such as `drive-pr` there. The definitions point to
the installed plugin for scripts and references. Refresh also removes
retired Jig definitions. A definition under a Jig skill's
name that Jig did not write stops the launch, and is left as it is. The
account's skills and provider policy stay across idle session sweeps.

**Claude Code plugin provisioning.** A `claude-code` provider account runs
with `CLAUDE_CONFIG_DIR` isolated to its claimed `config_dir`, so the host's
`~/.claude` plugins and credentials never enter the pass. Before each stage
starts (after `claimAccountDirectory` establishes ownership), the wrapper
registers the running Jig plugin (`jig@jig`, user scope, pointing at the
running plugin directory) in the profile's `plugins/installed_plugins.json`,
`plugins/known_marketplaces.json`,
`plugins/marketplaces/jig/.claude-plugin/marketplace.json` and
`settings.json` (`enabledPlugins: { "jig@jig": true }`), recording its managed
metadata in `.jig-provider-plugin.json`. That gives the launched session
Claude Code's `/jig:*` slash commands, agents and hooks while making
`claude plugin list --json` in that `CLAUDE_CONFIG_DIR` answer consumer
plugin-discovery hooks. Re-running on subsequent launches is idempotent,
updates the registration and prunes the cached versions it registered under
`plugins/cache/jig/jig/` when the running Jig plugin version changes (a
directory no managed record names is the operator's and stays), leaves
other plugins and any operator `settings.json` that already enables `jig@jig`
intact, replans instead of replacing a shared file another Claude Code
session or an operator changed after it was read, refuses to overwrite
unmanaged operator files or an unclaimed
non-empty directory (failing closed before the stage starts), and stays
across idle session sweeps. `settings.json` and the other shared files are
replaced only while they still hold the text the plan read.

**Claude Code workspace trust and context window.** Before a `claude-code`
provider launch starts, the wrapper also ensures `.claude.json` in the claimed
`config_dir` records `projects["<path>"].hasTrustDialogAccepted: true` for the
launch's primary checkout root (and its canonical real path when symlinks
resolve elsewhere), because Claude Code otherwise ignores
`.claude/settings.json` `permissions.allow` in headless passes. Claude Code
resolves a linked git worktree's trust to its primary checkout root, so a
workspace that is a linked worktree of that checkout (Git names the same
primary checkout for both, compared by real path) needs no entry of its own:
every fresh dispatch worktree is trusted through the primary checkout's entry.
A workspace that is not one of its linked worktrees, or whose primary checkout
Git cannot name, needs its own entry as well. A missing profile is created
exclusively and writes skip paths already trusted. Jig does not replace an
existing `.claude.json`: Claude Code can write it without participating in
Jig's lock, so an update that needs an existing profile fails closed and its
paths must be provisioned before that profile is first used.
Idle sweeps leave `.claude.json` intact. When the
account declares `context_window`, the launch record carries it and the stage
environment sets `CLAUDE_CODE_MAX_CONTEXT_TOKENS` (plus
`CLAUDE_CODE_DISABLE_1M_CONTEXT=1` when `model` carries `[1m]` and the window
is under 1,000,000), after stripping ambient host values from every launch. A
route selecting a model other than the account model is refused while a context
window is configured.

**Launch and checkout settings.** The account directory check runs at
admission. Host-managed settings and host-supplied launch arguments are
trusted host configuration. The harness also reads the checkout's settings
once it starts. Claude Code's `.claude/settings.json` `env` block can set a
routing variable inside a pass. These settings carry the same trust as the
checkout's hooks and enable Jig's plugin and hooks. The harness takes its
own configuration snapshot when it starts.

**Interactive sessions.** A provider account's stage output is redacted as
it streams, so a harness's terminal interface would lose its terminal. A
provider account is therefore never admitted for an interactive session,
and says so in its held reason; its stages run headless.

**Redirects and compatible profiles.** *(Historical `main` release `v0.442.5`; superseded by the hosted Hub.)*
On the retired standalone dispatcher (`v0.442.5`), the loader held a base URL's host
to the provider's own or one `provider_hosts` (or a profile's `allowed_hosts`)
named, and started an ephemeral in-process loopback forwarder
(`plugin/dispatch/lib/provider-forwarder.ts`, bound to `127.0.0.1:0` with a
per-launch 256-bit random path prefix and strict `Host` check) inside the
launch supervisor just before a guarded stage started, closing it when the
stage exited. In the hosted Hub on `main`, that per-launch forwarder and its
two direct-route carve-outs below are gone: isolated passes run inside a
Linux network namespace with a fresh `$HOME`
(`packages/harness/src/isolation.ts`), where
`packages/harness/src/model-gateway.ts` enforces exact `CONNECT` host:port
allowlisting for Claude Code, `packages/harness/src/codex-gateway.ts` rejects
`CONNECT` and forwards only `POST /responses`, and governed outbound HTTP
calls use `redirect: "manual"`.

Under the retired forwarder in `v0.442.5`:

- **Admitted compatible profiles.** `anthropic-messages` (`claude-code`, via
  `ANTHROPIC_BASE_URL`, with `settings.json` `env.ANTHROPIC_BASE_URL`
  refused so it could not override the forwarder) and `openai-responses`
  (`codex`, keeping `$CODEX_HOME/config.toml` pinned to the profile's
  canonical `base_url` while passing `-c model_provider="jig-profile"` and
  `-c model_providers.jig-profile.base_url` to the ephemeral forwarder for
  that launch, and holding accounts when `drive.codex_pass_args` carried
  flags that overrode provider routing such as `-p`/`--profile`, `--oss`,
  `--local-provider`, or `-c model_provider*`) were both admitted. Any
  compatible profile whose harness lacked a redirect-guarded request path
  stayed held with that reason.
- **Built-in routes (retired carve-outs).** Built-in `claude-code` (`anthropic`, `openrouter`,
  with `settings.json` `env.ANTHROPIC_BASE_URL` refused when `base_url` was
  explicit, while leaving a default-route `anthropic` account direct when its
  `settings.json` set `ANTHROPIC_BASE_URL`) and `opencode` (`melious`,
  `opencode-go`, `openrouter`, via `OPENCODE_CONFIG_CONTENT` `baseURL`)
  ran through the per-launch forwarder. Built-in `codex` (`openai`)
  used WebSocket upgrades and ignored `OPENAI_BASE_URL`, so it stayed direct
  in `v0.442.5`.
- **What every hop enforced.** Every upstream call sent `redirect: "manual"`.
  A `301`, `302`, `303`, `307`, or `308` response (and any other `3xx` with
  a `Location` header) was never returned to the harness with `Location`. The
  forwarder checked the target URL for valid syntax, no userinfo, no
  HTTPS-to-HTTP downgrade, matching port, membership in the account's
  allowed hosts, and a 5-hop cap; any refusal returned HTTP 502 with
  `x-should-retry: false` before the request body or credential could reach
  that host.
- **A silent provider.** Each upstream request had 10 minutes to send its
  response headers, or the harness got HTTP 504. A response that had started
  could stream for as long as the stage ran. A forwarder that could not start
  refused the launch before its stage (`redirect-guard`).

### The credential reference

A credential in the configuration is a **reference**, an opaque string such as
`op://Vault/item/field`, and its value is never written in any file Jig reads
or writes. The host chooses how a reference is resolved with one key of the
machine file:

```yaml
credential_command: [op, read, --no-newline]
credential_timeout: 10s
```

The contract of the command:

- It is an argument list, run without a shell (on Windows, a `.cmd` or `.bat` shim runs through `cmd`, so use a direct executable to keep that guarantee). Jig appends the reference as
  the last argument, as one argument, so a quote or other shell character in a reference is not interpreted. The loader itself refuses a reference with whitespace in it, so address a vault item whose name has a space by its item ID, which 1Password's reference syntax accepts in place of the name.
- Its first word is a bare program name, looked up on `PATH`, or an absolute
  path; the loader refuses a relative path (`./op`, `bin/op`). It runs in the
  home directory, never the resolving process's working directory or an
  untrusted checkout, with only the absolute entries of its `PATH` outside
  those checkouts (after resolving symlinks), and a bare name is resolved to
  its canonical absolute path on that `PATH` before it starts
  (`packages/harness/src/shared/machine-file/credential-command.ts`), so no
  program planted in a checkout runs with the vault's variables.
- It runs with a small base of the host's environment (`PATH`, the home, the
  user, the locale, the temporary directory, `JIG_HOME`, and the XDG base
  directories) and the variables `credential_env` names, such as a vault's
  session or service-account token (`OP_SERVICE_ACCOUNT_TOKEN`), never a pass's
  environment (`packages/harness/src/shared/machine-file/credential-env.ts`). A
  host whose vault needs a variable lists it there.
- Its standard output is the value. One trailing newline is removed. A value
  that is empty, collides with a redaction marker
  (`packages/harness/src/shared/machine-file/sink-markers.ts`), is not valid
  UTF-8, holds a newline or a null character inside it, is under 8 characters
  (UTF-16 code units, as the masking counts them), or is over 4 KiB is refused,
  and so is command output holding more than 256 distinct maskable values
  (`MOST_VALUES_PER_COMMAND`).
- It succeeds with exit 0 within `credential_timeout` (10 seconds by
  default). `packages/harness/src/shared/machine-file/provider-credential.ts`
  returns a closed failure code (`credential-command`,
  `credential-rate-limited`, or `unreachable`), evaluated in this precedence
  order:
  1. Missing `credential_command` or a failed `credentialLaunch` check returns
     `credential-command` before spawning.
  2. After the command finishes, caller cancellation (`signal.aborted`) is
     checked first and returns `credential-command`.
  3. Next, `commandFailure` checks output buffer overflow (`bufferExceeded`)
     before timeout (`timedOut`), so an overflowing command returns
     `credential-command` even if it also timed out.
  4. A timeout without cancellation or buffer overflow returns `unreachable`
     before inspecting exit status or stderr.
  5. For any other unsuccessful exit (`code !== 0`, covering non-zero exits,
     spawn failures, and signal termination), `failedCommandExit` first refuses
     captured output with more than 256 distinct maskable values as
     `credential-command`, and otherwise scans the stderr tail line by
     line—including when the process ended on a signal (or failed to spawn):
     any line containing a recognized rate-limit signal whose immediate
     pre-match context does not negate it returns `credential-rate-limited`,
     and every other unsuccessful exit returns `credential-command`. Negation
     is evaluated against each matched signal rather than the whole line (so a
     negated clause does not suppress an independent rate-limit signal on the
     same line), and recognizes a `non-` prefix or a negative cue (`not`, `no`,
     `never`, `neither`, `nor`, `without`, `cannot`, or an `n't` contraction)
     separated from the signal by up to three modifiers (`-ly` adverbs other
     than additive focus adverbs such as `only` or `merely`, closed-class
     temporal/degree adverbs, copular/aspectual auxiliaries), plus an optional
     direct causal link (`due to`, `caused by`, `because of`, `from`) and
     article.
  6. After a clean exit 0, a surviving background process in the command's
     process group (`groupSurvived`), more than 256 distinct maskable values in
     captured output, or an empty or otherwise refused value returns
     `credential-command`.

  The resolver only returns that failure code—it does not hold an account, back
  off, or raise a host need. Callers decide how to respond.
- **Current consumers.** The current callers of `resolveCredential` keep the
  resolved secret in memory only and never write it to a record, ledger, error
  message, or command line:
  - `packages/harness/src/shared/tracker/linear-routed-transport.ts` resolves
    the Linear application's `client_id` and `client_secret` references only
    when obtaining or renewing an application token, passing the repository
    root as the untrusted checkout boundary; the client ID and secret stay in
    memory for the token request and are never written to the token cache
    (`$JIG_HOME/linear-app/`). On resolution failure,
    `packages/harness/src/shared/tracker/linear-app-token.ts` records an
    internal `unauthorized` token failure, pauses retries in that process for
    5 minutes (`FAILURE_HOLD_MS`, except on caller cancellation), and the
    routed transport falls back to the personal key for application-routed
    reads.
  - `tools/procedures/judge.ts` resolves the judge's provider account
    credential once per judge session before reserving spend, capping
    `credential_timeout` to the remaining session time. It excludes the
    study's target and catalog checkouts and any Git working tree around the
    launch directory. It verifies and excludes registered linked worktrees
    of the target and catalog repositories, including bare repositories.
    For a separate Git directory without a verifiable checkout, point the
    study at the working tree's `.git` file. Credential
    resolution stops when a checkout boundary cannot be verified. The judge
    keeps the credential in memory
    for the request's authorization header (so the pre-send check rejects any
    request body carrying it). On resolution failure, nothing is reserved or
    sent and the session ends as `cancelled` or `timeout` if the run/session
    deadline or abort signal fired, otherwise `provider-failure`; a provider's
    HTTP 401 or 403 refusal of a resolved credential ends the session as
    `denied`.
  - *(Historical `main` release `v0.442.5`; retired with the standalone
    dispatcher.)* Previously, the standalone dispatcher resolved a provider
    account's credential once per launch in the launch's wrapper (never in the
    tick, since account identity is derived from the reference), kept the value
    in the wrapper's memory, its supervisor's, and the pass's environment (plus
    one pre-stage OpenCode Go [usage windows](#usage-windows) read), and on
    refusal started nothing, returned the launch's reservation, and held the
    account so later ticks passed over it; only the provider's own refusal of a
    resolved credential was the separate `unauthorized` account hold.
- Each process remembers resolved credentials and maskable lines and fragments
  from captured command output in memory
  ([`plugin/shared/credentials.ts`](../plugin/shared/credentials.ts)), scoped
  to an active `openSecretScope` (forgotten when that scope closes; values
  remembered outside a scope stay for the process lifetime). Remembered values
  are never evicted while their scope is open: instead, `provider-credential.ts`
  bounds the source by refusing any command whose captured output holds more
  than 256 distinct maskable values (`MOST_VALUES_PER_COMMAND`) before
  remembering any of them.
- Every place text is recorded masks the **exact resolved value** (and any
  variables named in `JIG_SECRET_VARIABLES`) alongside `credentials.ts`'s
  pattern masking, which recognises only credential-shaped text and cannot
  catch an opaque value printed alone. *(Historical `main` release `v0.442.5`;
  retired with the standalone dispatcher.)* On the retired standalone
  dispatcher (`v0.442.5`), the stage's stdout and stderr were also redacted as
  they streamed
  (`plugin/dispatch/lib/stream-redact.ts`): the wrapper held back the end of
  what it had read for as long as it could still begin the credential, so a
  value cut across two reads was replaced whole before reaching the terminal or
  output spool and before retention boundaries cut the output, and the
  transcript copy masked the exact value wherever it was written (a field
  ending partway through the credential could still hold part of it).
- **The original transcripts.** *(Historical `main` release `v0.442.5`; retired
  with the standalone dispatcher.)* On the retired standalone dispatcher
  (`v0.442.5`), a provider account's `config_dir` belonged to Jig: the harness
  kept each
  session there (its transcript, file snapshots, debug log; the harness's
  `sessionStores`), and the original could hold whatever the pass printed. Once
  the launch's exit was recorded, with its cost read and its redacted copy
  kept, the wrapper removed every entry of those stores that carried one of the
  launch's session ids, leaving other sessions on the account alone. A harness
  that kept every session in one database (OpenCode's `opencode.db`) named the
  command that deleted one session's rows (`opencode session delete
  --standalone <id>`, which also deleted its child sessions); the wrapper ran
  it for each of the launch's sessions in the account's environment, with no
  credential, under a deadline of 15 seconds a session and 60 seconds in all. A
  wrapper that died before that step left its sessions behind, unredacted,
  since no other process held the credential to mask them; each tick removed
  the whole of the session stores of every provider account no launch record
  held a stage on (`plugin/dispatch/lib/provider-transcripts.ts`), so they were
  gone by the first tick that found the account idle. An account that was never
  idle kept a crashed launch's sessions until it was. Both acted only on a
  directory Jig owned: the wrapper wrote a marker into the account's
  `config_dir` before its first stage, and only when that directory was absent
  or empty, so a person's `~/.claude` or `~/.codex` named there was never
  marked and nothing in it was removed.
- `credential_env` names reach the credential command and never a pass. When
  the machine file loads
  (`packages/harness/src/shared/machine-file/credential-env.ts`), base variable
  names, names kept in `process.env_keep`, names the process runtime never
  passes on (`PATH`, `NODE_OPTIONS`, `LD_` variables and the like), and names
  in the routing namespace are refused; `credentialEnvOf` builds the command
  environment from the base variables plus `credential_env` (using
  `process.path` as `PATH` under `runtime: process`). *(Historical `main`
  release `v0.442.5`)*: on the retired standalone dispatcher, every launch
  environment also stripped `credential_env` names and a wrapper whose machine
  file did not read started nothing.
- `credential_command` is read only from the machine file, so a repository
  cannot choose what runs on the host. With no command, a provider account is
  refused at load with that reason. 1Password's `op://` form is one
  implementation. Any command that prints a value for a reference is another.

### The identity of each kind of account

An account's identity is what the dispatcher compares a launch's account with
before it starts anything, what the budget record keys a quota by and what a
drive's lock names so a re-arm lands on the same account.

| Account | Identity |
| --- | --- |
| Claude subscription | The login email in `config_dir`'s `.claude.json`. The forms `token:<fingerprint>` (from `CLAUDE_CODE_OAUTH_TOKEN`) and `api-key:<fingerprint>` (from `ANTHROPIC_API_KEY`) exist in the resolver, and a launch never meets them, since its environment has those variables removed |
| Codex subscription | The login email in the `id_token` of `auth.json`, else the `account_id` |
| Codex with a key | `api-key:<fingerprint>`, from `OPENAI_API_KEY`, or from `auth.json` with `auth_mode: apikey`. The fingerprint is the first 12 hexadecimal characters of the SHA-256 of the key, so the identity names the key and the key is not recoverable |
| Provider account | `provider:<provider>:<fingerprint>`, where the fingerprint is the first 12 hexadecimal characters of the SHA-256 of the credential **reference** and the base URL, joined by a newline |

A provider account's identity hashes the reference and not the value. Rotating
the key behind a reference then keeps the account's caps, ledger and walls,
and resolving the identity needs no secret. The cost is that two references to
one key are two accounts, which the file's author controls. The drive's
account hash (`acct-<16 hex>`) is computed for a provider account from its
identity. It is `null` for a `token:` or `api-key:` identity: a fingerprint
never proves which account a wall belongs to, since two credentials can bill
one account, and the comparison then resolves toward stopping. A provider
account's identity is the account by definition, since the reference is what
the file's author declared to be it.

### The spend cap

Every pay-per-token provider account has a **daily cap** and may have a
**per-run ceiling**. A flat-rate provider account takes no cap, and a
subscription account has neither: its limit is the vendor's.

- **The day.** A day runs from midnight to midnight in `spend_cap.timezone`
  (UTC by default). The cap refills whole at the boundary and the refusal's
  reset time is that boundary. A host whose provider bills in another zone
  sets its zone; the provider's own limit is the hard backstop and should be set
  at or above the daily cap. The budget record keeps each account's spend under
  the account's date in its zone, so a zone whose offset is not a whole hour
  needs no special case; the record holds a week of days. `daily` and
  `per_run` must be positive; a zero or negative value is refused at load.
- **What counts.** The day's spend, kept in the budget record, is the cost of
  every pass that ended that day with a reported cost, plus the reservations
  of the passes running now (on whichever day they were taken), plus the full reservation retained for a pass that
  ended with no report or with an unknown cost, beside any cost some of its
  requests reported. A pass counts on the day it
  ends. The [ledger](outbound-calls.md#model-providers)
  holds the same costs as hourly totals for reports, and each pass's own cost
  is on its launch record.
- **Admission is per launch.** Jig does not send the model requests, so it
  cannot refuse a request. It admits a launch if the remaining cap covers its
  reservation, and refuses it as `rate-limited` until the boundary if not; a
  budget record that cannot be read is refused the same way. A
  remaining cap of zero or less covers nothing, whatever the reservation. The
  reservation is the per-run ceiling when the account has one, else the mean
  cost of the account's last 20 passes, from its launch records, else one tenth of the daily cap.
- **The cap is not a hard stop.** A pass that costs more than its
  reservation finishes and the day's total is recomputed with its real cost; the
  next launch is refused only if the remaining cap then fails to cover its
  reservation. The per-run ceiling is the bound on one pass. Planned: it is passed to the
  harness as its own budget limit where the program has one. Today the ceiling
  is checked against the usage reported when the pass ends, and a pass over it
  is said in the wrapper's log and kept with both amounts on its row; raising
  one need naming the account, the pass and both amounts is planned.
- **Reporting.** Planned: a day's spend that would pass the cap before the day
  ends, at the rate of the last hours, raises the low-quota need of the ledger,
  naming the stages that spent it. A cap that has been reached shows on the dashboard
  with its boundary.
- **A unit.** The ledger records a provider account's cost in micro-dollars
  (millionths of a US dollar) and the cap is compared in the same unit, so
  neither a float nor a currency string sits in a row.

- **In the Hub.** A Hub keeps one day's total per account for all of its hosts.
  Its configuration holds the caps and the prices, and the reservation of a
  launch is where a run takes its ceiling
  ([packages/hub/README.md](../packages/hub/README.md#spend-caps-for-metered-accounts)).

### Usage windows

A flat-rate plan has no cap of Jig's: the vendor bounds it in **usage
windows**, each a share of the plan's allowance that refills when the window
resets. An OpenCode Go plan has three at once: a rolling window of five hours
(a fifth of the month's allowance), a weekly one (half of it) and the monthly
one. Without reading them, the dispatcher learns a window is spent only when
a pass meets the provider's 429 partway through.

- **Where it is read.** OpenCode's usage endpoint answers each window as a
  status (`rate-limited` once it is spent), a percent used and the time it
  resets. Its address is the account's `base_url` origin and
  `/zen/go/v1/usage`, the path OpenCode's own client reads, so it is on the
  host the account's base URL is already held to; the key goes as a bearer
  token. Only the launch's wrapper holds the key, so the read runs there,
  after the credential resolves and before the stage starts, and the tick
  still never runs the credential command.
- **What it costs.** One request, through the governed transport: a
  deadline of 10 seconds, one ledger row under `model-provider:opencode-go`
  with the operation `UsageRead`, keyed by a hash of the account's identity,
  and the endpoint's own 429 held in the budget record until its
  `Retry-After`. What a read found, the windows or the failure, is kept under
  the dispatch state's `usage-windows/`, named by a hash of the identity and
  holding no key, and the endpoint is not asked again for the account within
  5 minutes of the last request: a launch in that time decides on the kept
  reading. An account therefore costs about one request every 5 minutes,
  some 288 a day, however many launches it takes, and an idle account costs
  none. Nothing locks the read, so launches on the account that start
  together after a reading expires may each send one. OpenCode does not
  publish the endpoint's own rate limit.
- **A spent window parks the account.** A window that is `rate-limited`, or
  at 100% or more, parks the account until its reset, through the account's
  wall, which admission already reads. With several spent, the park lasts
  until the latest of their resets, since each must reset before a pass can
  run. The launch that found it starts nothing and gives its reservation
  back, and no other launch is admitted on the account until the wall lifts;
  an account of the same provider keeps launching. Its exit is the
  wrapper's, marked as refused before the stage with the account's quota as
  its startup failure, so no reader takes it for a drive's or a session's
  exit: it spends no attempt, its claim tells other hosts it never
  executed, the drive or the item is launched again once the account admits
  it, and no person is asked. A refused key is recorded the same way, with
  the account's sign-in as its startup failure. A refusal that holds nothing
  (the credential command did not answer in time, or the account is no
  longer the one admitted) is never read as a drive's exit either, but it
  counts as an attempt, so one that repeats every tick stops at the drive's
  attempt limits. A park or hold that cannot be written marks the exit as on
  an unrecorded wall, which keeps the account closed until a person clears
  the record. A reset is believed at most 32 days ahead, so no answer parks
  an account for longer.
- **A refused key is held.** A 401 or 403, or an answer whose error is an
  `AuthError` or an `EntitlementError`, is `unauthorized`: the account is held
  for `wall_backoff` with its one sign-in need, as for a credential reference
  that does not resolve. A launch within 5 minutes of that answer is refused
  the same way, from the kept reading.
- **Any other failure lets the launch go ahead.** No answer within the
  deadline, a server fault, an answer that does not read (a window missing, a
  percent that is not a number, a reset that is not a time or one more than
  32 days ahead, which no window of the plan has) or the endpoint's own 429
  parks nothing: the launch starts as it would without the
  read, the wrapper's log says why, and the failure is kept beside the
  reading. A failure is also reused for 5 minutes, so an endpoint that does
  not answer is not asked by every launch.
- **What a reader sees.** `jig budget` adds the account's windows to its
  line (each window's percent and reset, when they were read, and the last
  read's failure), and the dispatch dashboard shows the same under the
  account's row. A window spent shows as the account's wall, with its reset.
- **What it does not catch.** A reading is up to 5 minutes old, and a pass
  that runs for hours can spend a window after its launch was admitted: the
  provider's 429 then ends that pass. A failed OpenCode drive can park the
  account when its events report the refusal. A later dispatch launch can
  also park the account before it starts if the usage-window read shows
  an exhausted window.

### The open model vocabulary

Today the model names a tier may map to are a closed list of families
(`plugin/shared/model-families.ts`, with the loader's refusal of an alias
outside it unless `routing.family_tiers` waives it with a reason). The list
stays as the **defaults**, and it stops being an allowlist.

- `routing.models.<harness>.<tier>` accepts any model identifier the harness
  accepts, not only a family alias. The harness's key is a registered harness,
  or any runtime key that matches the loader's pattern as today.
- `routing.model_tiers.<harness>.<model-id>` gives a model outside the list its
  capability tier, one of the tiers of the
  [model routing policy](../modules/M0-instruction-architecture/reference/model-routing-policy.md),
  and a reason. It replaces `family_tiers` as the way to say what a name is
  worth, and `family_tiers` entries are read as its entries. A model with no
  entry is **refused** (fail closed) wherever a route needs its capability
  tier: names stay open, but an identifier outside the defaults must declare
  its tier in `model_tiers` before a route uses it. A Scout-tier model is still
  refused for an implementer, and that refusal cannot be waived.
- A tier maps to a model **per stage** as well:
  `routing.stages.<stage>.models.<harness>.<tier>`, for the stages the
  dispatcher launches (`pickup`, `rearm`, `followup`, `steward`).

**Precedence.** The layers of the
[configuration reference](../plugin/CONFIGURATION.md#configuration-layers)
apply (environment over repository over user), and a stage's row is more
specific than the row for all stages. For a stage, a harness and a tier the
dispatcher takes the first of: the stage's row at the highest layer that sets
it; the all-stages row at the highest layer that sets it; the default. A host
that sets the steward's model in its user file gets it in every repository,
unless a repository sets that stage's row itself.

Two passes whose default is not a `routing.models` cell read only their
stage's own row in place of that default, so a repository that sets no stage
row keeps them on it: a follow-up's pass runs on the `followup` row's
standard cell, else the agent's own model; a Claude Code pass of a drive the
dispatcher starts runs on `drive.pass_model`, else the `rearm` row's standard
cell, else `sonnet`. A tier a pass names through `drive.pass_model` or `--pass-model` resolves through the stage's
row first, then the all-stages row; the follow-up's own cell is not a tier selection.

The family list's role in the audit and in the route's reasons is unchanged.

### The provider allow list

A repository names the providers its code may be sent to, in its own
`dispatch` section of `.config/jig.yaml`:

```yaml
dispatch:
  allowed_providers: [anthropic, openai, openrouter]
```

- **The key and its values.** `dispatch.allowed_providers` is a list of provider
  names, spelled as `provider` is in a provider account, and `anthropic` for
  Claude Code's subscription accounts and `openai` for Codex's.
- **Where it is read.** From the file as the default branch holds it on the
  forge, by the dispatcher's forge reader and its section parser, never from a
  checkout. A branch, the user file and the environment cannot set it, so an
  unreviewed branch cannot widen it. The machine's file chooses the accounts
  that exist and the repositories the host serves, and cannot add a provider
  the repository's list lacks.
- **What an absent list means.** This rule is the local dispatcher's; under a
  hosted Hub an absent list
  [restricts no provider](../packages/hub/README.md#several-agents-at-once).
  The repository uses the accounts it uses now:
  the Claude and OpenAI **subscription** accounts. A `provider` account is
  never admitted by an absent list, even one whose provider is `anthropic` or
  `openai`: it needs the list to name its provider. Every new provider is
  opt-in per repository. This is a default, open to the person: the ruling that a
  repository with no list has no provider outside those two accounts stands
  unless the person rules otherwise.
- **A subscription account is checked like a provider account.** The vendor is
  the provider: Anthropic for Claude Code, OpenAI for Codex. A repository whose
  list names only `openrouter` therefore has no launch on a Claude or Codex
  subscription account, since its code would reach those vendors too. An
  absent list is the list `[anthropic, openai]` for subscription accounts
  only.
- **Its reach.** Every launch that sends the repository's code or its tracker
  text to a provider: pickups, re-arms, follow-ups, steward passes and the
  [measurement's](#measuring-a-fast-decision-model) replays (planned: the
  measurement is built later, and the list applies to dispatch launches now). A session a person
  starts is the person's. A harness that routes onward (OpenRouter forwards to
  the model's own provider) is allowed by the name the list holds; the list does
  not name the providers behind it.
- **A refused launch.** The launch does not start and nothing is reserved. Its
  receipt and the dashboard line give the reason `provider-not-allowed`, naming
  the provider and the repository, as any other hold does. It raises no need
  per launch. When the repository has work ready and no account on the host
  that its list allows, the dispatcher shows one repository need alongside
  the launch refusals in the dashboard. The need names the allowed providers
  and clears when the list or the host's accounts change to admit an account.

### The harness profile of a stage

A stage (`pickup`, `rearm`, `followup`, `steward`) runs under a **harness
profile**: the configuration the harness starts with, kept apart from the
host's own configuration of that program. A profile has these parts:

- **Jig's base profile for the harness**: the instructions, skills and settings
  Jig supplies. For a third-party harness it disables that program's login with
  a Claude Pro or Max subscription.
- **The repository's additions**: instructions, system-prompt text and skills
  a repository names under `dispatch.profile.<stage>`, read from the default
  branch like the allow list. They add to the base profile and never remove from
  it.
- **Extensions that run code**, such as a harness's own plugins or hooks, load
  only from the host's allowlist in the machine file
  (`harness_extensions.allow`, a list of names and checksums). A repository
  cannot add one.
- **A directory of its own**: the profile is built under the account's
  `config_dir` for the launch, never in the host's `~/.claude`, `~/.codex` or
  OpenCode directories. A profile writes no credential to disk: the credential reaches
  the program through its environment only.

Claude Code and Codex keep their accounts' `config_dir` as the profile until
their profiles are built, and a subscription account's login stays in it.
OpenCode's profile is its XDG base directories beneath the account's
`config_dir` and the [provider pin](#the-provider-pin).

### The harness trial

OpenCode is the opt-in third harness, proven on one stage first: drive-pr
passes on one host's trial accounts, each a provider account. It is tried
before pi, which stays the alternative, because it reaches each provider
through that provider's own chat-completions API: the provider's prompt
caching works as the provider built it, and the program's own catalog names
the providers and models, Melious and OpenCode Go among them, so no account
needs a translating endpoint. Running Claude Code against a provider's
Anthropic-compatible endpoint instead depends on that translation reporting
cache reads and token counts the way Anthropic's API does; one that reports
no cache reads bills every pass's whole context again. OpenCode 2.x (`>= 2.4.4`) also runs subagents and reads `SKILL.md` skills,
and its headless pass command runs standalone and archived (`--standalone
--archived --format json --title <title>`), with model variants folded into
`-m <provider>/<model>#<variant>` and auto-approval (`--auto`) as options.

OpenRouter and the Gemini API are provider accounts.
The rest are plans whose vendor sells a login or a key: a plan's key makes a
provider account, and a plan that gives only a login makes a subscription entry
with a `harness` key, where the vendor's terms allow it:

- OpenRouter, through `OPENROUTER_API_KEY`;
- the Gemini API with a key, through `GEMINI_API_KEY`, running Gemini 4 Neon;
  Vertex AI is the other documented route, through `GOOGLE_CLOUD_API_KEY`, or
  Application Default Credentials with `GOOGLE_CLOUD_PROJECT` and
  `GOOGLE_CLOUD_LOCATION`;
- an OpenAI subscription login, only once OpenAI's own wording allows a third-party
  harness;
- OpenCode Go, a flat-rate plan with a key, through `OPENCODE_API_KEY`, on
  OpenCode;
- Melious, a European provider with flat-rate coding plans, through
  `MELIOUS_API_KEY`, on OpenCode;
- a Z.ai coding plan, with the caution its terms of use give;
- a MiniMax M Plan.

A Claude Pro or Max login and a Google consumer subscription login (Gemini CLI
or Antigravity OAuth) are **never** routed through OpenCode, pi or any other
third-party harness: OpenCode runs only under a provider account, whose pin
enables its one provider, and no third-party harness receives a Google consumer
login. pi is the alternative if OpenCode fails. The standalone harness
runs the native Antigravity CLI (`agy -p`, version `>= 1.5.30`) through its
own adapter. The dispatcher exercises admission for workloads on a named
user's own [eligible seat](../GLOSSARY.md#personal-seat) in fixtures.
Google sign-in stays inside the native client's isolated profile, and
API-key, gateway, shared-account and personal-seat routes stay distinct
without silent fallback
([FAQ checked 2026-12-19](https://antigravity.google/docs/faq/#can-i-use-antigravity-cli-headless-mode-from-another-harness-or-share-accounts)).

The trial records, for each pass, its cost, the rounds the drive took to
converge, how it ended and how often it parked, beside the same figures for the
host's subscription passes over the weeks before. Whether OpenCode or any
third harness becomes a default is a ruling a person makes from that record.

### Measuring a fast decision model

The dispatcher's deciders are language models running on a subscription. Some
of their decisions are narrow enough that a fast model might make them. The
first step is **one offline measurement and nothing that switches**: a fast
model is scored against today's decider on decisions already recorded, the
steward's first.

**The model set.** z-ai/glm-5.3-flash and claude-haiku-5.5, both through
OpenRouter. The calls go through the provider transport the spend-cap step
builds, on a provider account of their own whose `provider` is `openrouter`,
with its own cap and per-run ceiling.

**The records.** The steward's recorded runs: the digest the steward was
given, and the records it submitted (`rearm`, `resume`, `need`, `facet`,
`order` and `cause`), kept in the dispatcher's state. The replay set is every
run at least 7 days old whose digest is still retained, so each record's
outcome is known and the input is intact. A run whose output the dispatcher has
erased after retention is left out. A repository
contributes only if its allow list names `openrouter`, and the digest is sent
as recorded, masked by `credentials.ts`.

**The truth.** The decider's record as it was made, except that a record a
person reversed or cleared is scored as the person's answer.

**What is scored.** Most steward records are `need`, so raw agreement rewards
always answering `need`. The measurement scores each record kind
**one against the rest**, over every (run, target, kind) record, where a
target may carry several records of different kinds, and several of one kind
that differ in their identity (a facet's name, for example). A record matches
the decider's when kind, target and identity agree; a duplicate counts once. A model
that always answers `need` has no recall on any other kind and no precision on
`need`'s absences. For each kind it reports precision, recall and field
agreement (the fields a record's shape requires of a match, such as the target
and the act of a `need`).

**The pass threshold, per record kind.** A kind with fewer than 30 records in
the replay set is reported and given the verdict `insufficient`, never `pass`;
for `order` the count is the scored runs, so thirty recorded orders that are
all too short to score are `insufficient` too.

| Kind | Precision | Recall | Field agreement on matches | Why this bar |
| --- | --- | --- | --- | --- |
| `need` | 0.90 | 0.95 | 0.85 (the target and the act) | A missed need leaves a person unaware; a spurious one is noise they read |
| `rearm` and `resume` | 0.98 | 0.90 | 0.98 (the target and the account) | A wrong action starts a pass or moves a drive |
| `facet` | 0.95 | 0.85 | 0.90 (the facet and its value) | A wrong value mislabels an item |
| `cause` | 0.90 | 0.90 | 0.90 (the class) | A diagnosis a person reads |
| `order` | not scored | not scored | A run is scored when the recorded order holds at least 3 targets. Its score is 0 when the proposed order names fewer than 0.80 of the recorded targets, else the Spearman rank correlation over the targets both hold. The mean over scored runs is at least 0.80 | Few records; an order is a ranking, and a partial order must not pass by naming only the easy part |

The report's **verdict** is decided in this order: `not adequate` if any kind
with enough records fails its row (the report names it and the figure);
otherwise `insufficient` if any kind that decides what the steward does has
fewer than 30 records; otherwise `adequate for a steward trial`, which needs
every such kind to have enough records and pass its row. The report also gives the median
latency and the cost of the replay against the decider's, as figures and not
as a gate. A verdict that is `adequate` changes nothing: using a fast model for
a stage is a separate decision a person makes and a separate change.

### Skills in a neutral form

A skill's text names no harness. It refers to its own directory through a
substitution the harness fills in where the program has no variable for it, and
to the structured question through a named fallback: a numbered plain-text
question that ends the turn, where the program has no tool for it. A skill
that needs a capability says so by name (`background tasks`, `subagents`) and
the implementation's `capabilities` answer whether the harness has it.

## Build order

The sub-issues of the epic, one pull request each. The first wave:

- **This design**, the ADR and the amendment.
- **The open model vocabulary**: the loader accepts any identifier, adds
  `routing.model_tiers` and the per-stage rows.
- **The provider account kind**: the machine file's entry, the credential
  command, the identity forms, the allow list's key in the section parser and
  the admission check that reads it, and #860's removal made case-insensitive.
- **The spend cap, the cost ledger and the provider failure classes**: the
  budget record's day, the ledger's micro-dollar rows, the 402 and 429
  policies and the provider transport.
- **The harness interface** with Claude Code and Codex behind it, and the
  neutral forms of the skills.
- **The measurement**: the replay, the report and its verdict.

Then OpenCode as the opt-in third harness on one stage, pi the alternative.
Later: reading the usage windows of flat-rate plans other than OpenCode Go;
per-stage profiles; and the ruling on a default harness from the trial.

## Left out

- **A request-level budget.** Jig does not send the harness's model requests.
  Admission is per launch.
- **A resident proxy or gateway** every harness's requests go through. It
  would count requests across launches, and it is one more process to run
  and secure on every host, which
  [ADR-0013](../docs/adr/ADR-0013-records-not-a-daemon.md) declines. (The
  redirect guard above is an ephemeral loopback forwarder inside each
  guarded launch's supervisor that starts and exits with that one stage, not
  a resident daemon.)
- **Automatic failover to another provider.** A refused launch may go to
  another account of the same provider and harness that the repository's list
  allows. It never moves to another provider on its own.
- **Dollar caps for subscription accounts.** Their limit is the vendor's, read
  as a wall.
- **A fast model that switches on its own.** A measurement's verdict is
  information for a person.
- **A default-harness ruling and write-capable Antigravity automation.** Later
  steps of the epic; the native Antigravity CLI adapter currently admits only
  explicitly opted-in, bounded read-only workloads on a named user's own
  eligible seat.
