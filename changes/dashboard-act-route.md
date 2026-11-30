---
release: minor
---

### Added

- The dispatch dashboard has a guarded act route, off unless the machine file sets `dashboard.acts` with the tailnet logins that may act. On the private socket alone, `POST /act/plan` runs `jig send … --dry-run` and answers its plan, the plan's digest and a single-use nonce; `POST /act/send` with that nonce and digest runs the same command once; `GET /acts` answers the act log. A request needs a listed login and the tailnet grant's capability `jig-harness.dev/cap/dashboard` with `acts: true`, and a plan or a send the dashboard's own origin and `Sec-Fetch-Site: same-origin`. `merge` is refused, at most ten sends start a minute, one act runs per target at a time, and every send (after a `started` line, and only when its plan, run again, still has the confirmed digest) and every refused act request is a line in `dashboard/acts.jsonl`, which moves to `acts.jsonl.1` past 4 MiB under the state root. See [CONFIGURATION.md](../plugin/CONFIGURATION.md) and [the phone guide](../plugin/phone-access.md#acts).
- `jig send` run with `JIG_SEND_VIA=hub`, as the act route runs it, marks the answer record it writes with `via: "hub"`. Readers ignore the field, and such an answer is never an attested class's answer.
