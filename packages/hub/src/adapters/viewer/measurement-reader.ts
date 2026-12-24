// Scope: a viewer as the measurement reads take one. Those reads check the
// stored grant again themselves, and a group's part against its open session.
import { repositoriesWith } from "../../core/viewer/access.ts";
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import type { MeasurementReader } from "../../storage/index.ts";
import { viewerSubject } from "../../storage/viewers.ts";

export const measurementReader = (
  {
    principalId,
    grantRevision,
    parts,
  }: Pick<ViewerAccess, "principalId" | "grantRevision" | "parts">,
  repositories: MeasurementReader["repositories"],
): MeasurementReader => ({
  subject: viewerSubject(principalId),
  grantRevision,
  repositories,
  ...(parts ? { parts } : {}),
});

/** The reader of totals, which any of these capabilities opens for a
 * repository. */
export function totalsReader(
  access: ViewerAccess,
  repositories: MeasurementReader["repositories"],
): MeasurementReader {
  const allowed = repositoriesWith(
    access,
    "work.read",
    "health.read",
    "fleet.read",
  );
  return measurementReader(
    access,
    repositories.filter(({ repoId }) => allowed.includes(repoId)),
  );
}
