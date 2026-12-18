/**
 * Which tick last acted on each repository, one file per repository under
 * `acted/` in the state directory, holding that tick's run id. A tick that
 * applies marks every repository it observed, under the act lock; a tick
 * that lent a repository's observe locks (`tick-act-lock.ts`) reads the mark
 * once it has them back. Another tick's id there says that one acted on the
 * repository meanwhile, whatever it left behind: a launch, a notice, a label
 * or a closed claim.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { swallow } from "../../shared/errors.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { failureText } from "../../shared/failure-text.ts";

function markFile(root: string, slug: string): string {
  const digest = createHash("sha256").update(slug).digest("hex");
  return join(root, "acted", digest.slice(0, 16));
}

/** Record that tick `run` acts on repository `slug`. A failure leaves the earlier mark in place, so the caller must not act on the repository: the tick that wrote that mark would read it as unchanged. */
export function markActed(
  root: string,
  slug: string,
  run: string,
): Outcome<void, "unwritten"> {
  const path = markFile(root, slug);
  try {
    mkdirSync(join(root, "acted"), { recursive: true, mode: 0o700 });
    writeFileSync(`${path}.${process.pid}.tmp`, run, { mode: 0o600 });
    renameSync(`${path}.${process.pid}.tmp`, path);
    return ok(undefined);
  } catch (error) {
    return failed(
      "unwritten",
      `the act mark of ${slug} could not be written: ${failureText(error)}`,
    );
  }
}

/** Whether tick `run` may no longer be the last that acted on `slug`: another's mark, or one that does not read. */
export function actedSince(root: string, slug: string, run: string): boolean {
  try {
    return readFileSync(markFile(root, slug), "utf8") !== run;
  } catch (error) {
    swallow(error, `the act mark of ${slug} does not read`);
    return true;
  }
}
