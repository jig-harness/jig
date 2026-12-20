// Isolated consumer policy for the operated skill suite; never read another repo.
import { join } from "node:path";
process.env.JIG_OVERLAY = join(import.meta.dirname, "fixtures", "overlay.json");
process.env.JIG_REVIEW_TRIAGE_CONFIG = join(
  import.meta.dirname,
  "fixtures",
  "review-triage.yaml",
);
// The skills' scripts start each other through the harness: here, its source
// without the publication guard (skill-program.ts).
process.env.JIG_TEST_SKILL_PROGRAM = join(
  import.meta.dirname,
  "../../../../tools/packages/harness/skill-program.ts",
);
