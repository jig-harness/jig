/**
 * The requests a person makes of the dispatcher, as the tick reads them,
 * written for `jig send` (`send/`):
 *
 * - **A command label** (`dispatch-command-label`): `drive`, `rearm` or `hold`
 *   under the repository's prefix, added to or removed from a pull request
 *   in one `gh pr edit` call. The tick reads `drive` to arm a drive on a
 *   pull request with no ledger and `hold` to keep every stage off it
 *   (`labels.ts`); it never adds either, and removes `drive` only once a
 *   ledger exists.
 * The tracker starts an item for a pickup through the shared
 * `startForLine` operation.
 */
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { editLabels } from "./forge.ts";
import { failureText } from "../../shared/failure-text.ts";

/** Add (`add`) or remove a command label on pull request `pr` of `slug`. */
export async function writeCommandLabel(
  slug: string,
  pr: number,
  label: string,
  add: boolean,
  edit: typeof editLabels = editLabels,
): Promise<Outcome<void, "refused">> {
  const refused = (why: string, cause: unknown) =>
    failed(
      "refused",
      `the forge refused to ${add ? "add" : "remove"} ${label} on pull request ${pr}: ${why}`,
      cause,
    );
  let edited: Awaited<ReturnType<typeof edit>>;
  try {
    edited = await edit(slug, pr, add ? [label] : [], add ? [] : [label]);
  } catch (error) {
    return refused(failureText(error), error);
  }
  return edited.ok
    ? ok(undefined)
    : refused(edited.failure.reason, edited.failure.cause);
}
