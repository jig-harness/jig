// Scope: the environment names of the selection-audit failure records. Kept
// apart from the records' reader and writer so a test run that only names them
// loads nothing of the package selection.

/** Directory where full runs record failures for the selection audit. */
export const AUDIT_RESULTS_ENV = "JIG_SELECTION_AUDIT_RESULTS";

/** The producer (Actions job name, matrix leg included) a record is attributed to. */
export const AUDIT_PRODUCER_ENV = "JIG_SELECTION_AUDIT_PRODUCER";
