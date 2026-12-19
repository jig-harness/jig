import type { HubDefect, HubOptions } from "./types.ts";

export function reportDefect(
  report: HubOptions["onDefect"],
  defect: HubDefect,
): void {
  if (!report) return;
  const reportFailure = () => {
    console.error("The Hub defect hook failed", defect.traceId ?? defect.phase);
  };
  try {
    void Promise.resolve(report(defect)).catch(reportFailure);
  } catch {
    reportFailure();
  }
}
