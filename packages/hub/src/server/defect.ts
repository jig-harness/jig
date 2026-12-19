import type { HubDefect, HubOptions } from "./types.ts";

export function reportDefect(
  report: HubOptions["onDefect"],
  defect: HubDefect,
): void {
  if (!report) return;
  const reportFailure = (error: unknown) => {
    console.error(
      "The Hub defect hook failed",
      defect.traceId ?? defect.phase,
      defect.cause,
      error,
    );
  };
  try {
    void Promise.resolve(report(defect)).catch(reportFailure);
  } catch (error) {
    reportFailure(error);
  }
}
