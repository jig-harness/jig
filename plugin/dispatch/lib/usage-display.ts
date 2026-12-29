import { parseMs } from "../../shared/time.ts";
import type { LineUsageWindow } from "./dashboard-contract.ts";

type DisplayWindow = Omit<LineUsageWindow, "name">;

/** Describe the current window without carrying utilization forward across its reset. */
export function displayUsageWindow<T extends DisplayWindow>(
  window: T,
  nowMs: number,
): Omit<T, "status" | "percent"> & DisplayWindow {
  return parseMs(window.resetsAt) <= nowMs
    ? { ...window, status: "reset", percent: null }
    : window;
}
