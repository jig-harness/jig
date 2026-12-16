---
release: patch
---

### Fixed

- A corrupt saved Jira probe queue reading is rejected as unreadable instead of watching an undefined issue.
- A corrupt saved Jira repository scope no longer stops the Jira change probe from probing other valid repositories; the invalid repository path is reported in the probe's report and shown as dropped.
- Jira's global app quota is shared across sites for the same credential identity and no longer shared between independent Jira credentials, so a rate limit on one credential no longer holds another.
- A newly installed macOS Jira change probe job keeps the variables a person added to the installed dispatch job until the Jira probe job has a job file of its own; Jig's managed variables and `--env` values still replace them.
- `jig dispatch probe --service forge` runs only the forge probe, without a Jira dry run, Jira preview or Jira exit status; a dry run with no `--service` still previews Jira.
