---
release:
  hub: patch
---

### Fixed

- Kept HTTP 401 credential refusals distinct from missing Jira issues so `read` never answers `absent` and `issueNumbered` returns `undefined` without requesting the project, while 403 and 404 with a good project read still report absent.
- Stopped Jira project listings from triggering direct issue reads for unchanged issues, while preserving repository remap detection and open coverage-gap healing. The search now carries the facts that the Hub keeps, so an issue is still read again when its key, blockers, labels, priority, type, title, assignee, parent or status differ although its time stayed the same. That covers a blocker that closes in a project the Hub does not serve.
- Searched Jira within about ten seconds after its token file holds a new token, where the Hub offered no Jira issue for up to five minutes. A token that Jira refuses is tried this way once.
- Filtered stale open coverage gaps from removed Jira sites, previous cloud IDs, or removed projects out of Health `degradedSources` (Linear gaps show as before), and updated `bind-source` refusal messages to name Jira projects when Jira is configured while leaving Jira-off behavior unchanged.
