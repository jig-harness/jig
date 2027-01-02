---
unreleased: "repository documentation and internal tooling (.config, .github, CONTRIBUTING.md, modules, scripts)"
---

### Added

- The M2 generated-file inventory runner accepts two more programmatic options: `filter`, which runs only the checks it keeps while every declaration is still checked, and `spawnCommand`, which wraps the command each check spawns while results and findings still name the check as declared. Its command-line arguments and behaviour are unchanged.
