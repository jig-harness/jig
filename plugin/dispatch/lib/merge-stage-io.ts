/**
 * The delegated merge stage's admission reads and its merge, as one seam, so
 * a test can answer each read and fail on the write. The Ready timeline, the
 * drive ledger re-read and the journal's recovery and audits use their own
 * forge clients and are outside it.
 */
import { readMergeFacts } from "../../skills/drive-pr/scripts/lib/merge-facts.ts";
import { readAutomationFacts } from "../../skills/drive-pr/scripts/lib/trusted-automation-read.ts";
import { summaryReport } from "../../skills/drive-pr/scripts/summary-findings.ts";
import { mergeComparison, mergeItemFacts } from "./merge-evidence.ts";
import {
  checkMergeAuthority,
  mergeAtCertifiedHead,
} from "./merge-transport.ts";

export interface MergeStageIo {
  readMergeFacts: typeof readMergeFacts;
  mergeComparison: typeof mergeComparison;
  mergeItemFacts: typeof mergeItemFacts;
  readAutomationFacts: typeof readAutomationFacts;
  summaryReport: typeof summaryReport;
  /** The merge itself: the only call that writes to the forge. A shadow never makes it. */
  mergeAtCertifiedHead: typeof mergeAtCertifiedHead;
  /** The App and protection reads a shadow makes when its policy names an App. */
  checkMergeAuthority: (
    ...args: Parameters<typeof checkMergeAuthority>
  ) => ReturnType<typeof checkMergeAuthority>;
}

export const MERGE_STAGE_IO: MergeStageIo = {
  readMergeFacts,
  mergeComparison,
  mergeItemFacts,
  readAutomationFacts,
  summaryReport,
  mergeAtCertifiedHead,
  checkMergeAuthority: (...args) => checkMergeAuthority(...args),
};
