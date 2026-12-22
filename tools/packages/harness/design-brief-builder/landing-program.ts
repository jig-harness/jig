// Scope: prints what the landing check finds in the bundle named on the
// command line, without opening a browser.
import { landingFailures } from "../../../../packages/harness/src/skills/design-brief-builder/handback.ts";

console.log(JSON.stringify(landingFailures(process.argv[2] ?? "").failures));
