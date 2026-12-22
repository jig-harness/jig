/**
 * How a suite starts one of the local skills' scripts from this checkout, as
 * `jig skill` does but without its guard: a harness that is not installed can
 * prove no repository unmanaged, so it would refuse every write. These suites
 * are about what the scripts do; publication.test.ts and
 * local-scripts-end-to-end.test.ts are about the proof.
 */
import { join } from "node:path";

/** Bun's arguments that run `<skill>/<script>`; the script's own follow them. */
export const scriptArgs = (name: string): string[] => [
  join(import.meta.dir, "skill-program.ts"),
  "skill",
  ...name.split("/"),
];
