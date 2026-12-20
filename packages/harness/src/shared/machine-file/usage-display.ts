import { parseMs } from "../../../../../plugin/shared/time.ts";

/** One usage window as a line shows it. */
interface UsageWindowDisplay {
  /** `short` (Codex <=24h), `rolling` (five hours), `weekly` or `monthly`. */
  name: string;
  /** `ok`, `reserved` (at or above declared reserve), `rate-limited` once the window is spent, or `reset` after the stored window ends. */
  status: string;
  /** Null after the stored window ends. */
  percent: number | null;
  resetsAt: string;
  /** Full length of this window in seconds, when supplied by the usage source. */
  durationSec?: number;
  /** Declared free-percent reserve for this window, when configured. */
  reserve?: number;
}

type DisplayWindow = Omit<UsageWindowDisplay, "name">;

/** Describe the current window without carrying utilization forward across its reset. */
export function displayUsageWindow<T extends DisplayWindow>(
  window: T,
  nowMs: number,
): Omit<T, "status" | "percent"> & DisplayWindow {
  return parseMs(window.resetsAt) <= nowMs
    ? { ...window, status: "reset", percent: null }
    : window;
}
