### Changed

- A finished pickup on the hosted Hub opens its draft pull request at once, with no approval step: the pull request is where the change is checked and reviewed. It waits for the host's owner only when it changes a protected path, read from `.config/jig.yaml` on the branch the pull request goes into; a missing or unreadable policy protects every file. A dispatcher restart after the push still opens such a draft. Repair rounds and follow-ups still wait for approval.
