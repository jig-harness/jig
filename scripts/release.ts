// Scope: Jig's release step, through the `changelog` skill's release script
// (packages/harness/src/skills/changelog) with Jig's values from the `changelog:`
// section of .config/jig.yaml. After a merge to main it writes the change
// notes under changes/ into CHANGELOG.md, moves both plugin manifests to the
// next version when a note asks for a release, and deletes the notes.
// It is the local way to run the step (`--dry-run` to preview);
// .github/workflows/release.yml runs the same step through the skill's action.
// Every note waiting is one release (ADR-0002).
//
// Usage: bun scripts/release.ts [--dry-run] [--json] [--date YYYY-MM-DD]
// Exit: 0 written, or nothing to write; 1 a note is malformed; 2 an error.
import { join } from "node:path";
import { parseArgs } from "node:util";
import { cli } from "../lib/cli.ts";
import { runReleaseCommand } from "../packages/harness/src/skills/changelog/release.ts";

if (import.meta.main)
  cli(() => {
    const { values } = parseArgs({
      options: {
        "dry-run": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        date: { type: "string" },
      },
    });
    return runReleaseCommand({
      root: join(import.meta.dir, ".."),
      date: values.date,
      dryRun: values["dry-run"],
      json: values.json,
    });
  });
