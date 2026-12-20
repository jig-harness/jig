/** Conditional reads share one cache implementation and retain this caller's process transport. */
import { createConditionalCache } from "../../../../../../plugin/shared/gh-conditional.ts";
import * as proc from "../../../../../../plugin/shared/drive/proc.ts";
import { git } from "../../../../../../plugin/shared/drive/proc.ts";
export { withObservedEvaluation } from "../../../../../../plugin/shared/gh-conditional.ts";
export type {
  ConditionalGet,
  PrLiveness,
} from "../../../../../../plugin/shared/gh-conditional.ts";
export const {
  ghCacheDir,
  ghConditionalGet,
  ghConditionalProbe,
  ghObservedSlurp,
  resetProbeBaselines,
  readPrLiveness,
  checkSignalsUnchanged,
  cachedRepoView,
} = createConditionalCache({
  // Looked up at each call, so a test that replaces this module's `ghCall`
  // replaces the transport of every read here too.
  ghCall: (args, opts) =>
    opts === undefined ? proc.ghCall(args) : proc.ghCall(args, opts),
  git,
});
