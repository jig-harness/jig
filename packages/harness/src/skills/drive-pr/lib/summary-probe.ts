/**
 * `--check-addressed` reconciliation probe for `summary-findings.ts`, attaching
 * sticky metadata so `answer-summary-finding.ts` can decide whether a
 * re-emitted body-sourced finding's verified answer cannot count at the
 * reviewed head without a second forge read.
 */
import {
  printCliErr,
  printCliOut,
} from "../../../../../../plugin/shared/drive/cli.ts";
import {
  isReviewerLogin,
  stickyMarker,
} from "../../../../../../plugin/shared/drive/overlay.ts";
import { parseBodyFindings } from "../../../../../../plugin/shared/review-summary/backlog.ts";
import {
  fingerprintOf,
  MARKER_SAFE_FINGERPRINT,
} from "../../../../../../plugin/shared/review-summary/finding-fingerprint.ts";
import {
  parseReviewRound,
  reviewerStickyBody,
} from "./status/reviewer-sticky.ts";
import {
  type AddressedSource,
  findExactAnswers,
  findExactMarkers,
} from "./summary-addressed.ts";

interface AddressProbeStickyMetadata {
  reviewedSha?: string;
  backlogFingerprints: string[];
  winddownDeferred: string[];
  bodyFingerprints: string[];
}

function addressProbeMetadata(
  sticky: { body?: string; user?: { login?: string } } | undefined,
  reviewedShaOf: (body: string) => string | undefined,
  backlogOf: (body: string, reviewedSha?: string) => Set<string>,
  winddownOf: (body: string, reviewedSha?: string) => Set<string>,
): AddressProbeStickyMetadata {
  const body = sticky
    ? reviewerStickyBody(
        { body: sticky.body ?? "", user: { login: sticky.user?.login ?? "" } },
        isReviewerLogin,
        stickyMarker(),
      )
    : null;
  if (body === null) {
    return {
      backlogFingerprints: [],
      winddownDeferred: [],
      bodyFingerprints: [],
    };
  }
  const reviewedSha = reviewedShaOf(body);
  const bodyFingerprints = [
    ...new Set(
      parseBodyFindings(body).map((f) => fingerprintOf(f.path, f.line, f.text)),
    ),
  ];
  return {
    ...(reviewedSha === undefined ? {} : { reviewedSha }),
    backlogFingerprints: [...backlogOf(body, reviewedSha)],
    winddownDeferred: [...winddownOf(body, reviewedSha)],
    bodyFingerprints,
  };
}

interface AddressProbeInput {
  pr: number;
  sources: AddressedSource[];
  primaryArg: string;
  durableArg: string | undefined;
  markerSha: string | undefined;
  sticky: { body?: string; user?: { login?: string } } | undefined;
  reviewedShaOf: (body: string) => string | undefined;
  backlogOf: (body: string, reviewedSha?: string) => Set<string>;
  winddownOf: (body: string, reviewedSha?: string) => Set<string>;
}

/** Print the `--check-addressed` reconciliation JSON for `summary-findings.ts`. */
export function printAddressProbe(input: AddressProbeInput): number {
  const round = input.sticky?.body ? parseReviewRound(input.sticky.body) : null;
  const primary = input.primaryArg.split(",").filter(Boolean);
  const durable = input.durableArg?.split(",").filter(Boolean) ?? [];
  const requested = [...primary, ...durable];
  for (const fp of requested) {
    if (!MARKER_SAFE_FINGERPRINT.test(fp)) {
      printCliErr(
        `summary-findings: --check-addressed fingerprint '${fp}' is not MARKER_SAFE_FINGERPRINT-shaped`,
      );
      return 1;
    }
  }
  const { found, verified } = findExactAnswers(
    input.sources,
    new Set(primary),
    input.markerSha,
  );
  if (durable.length > 0) {
    for (const fp of findExactMarkers(
      input.sources,
      new Set(durable),
      undefined,
    ))
      found.add(fp);
  }
  printCliOut(
    JSON.stringify({
      pr: input.pr,
      unaddressed: requested.filter((fp) => !found.has(fp)),
      verifiedPosted: [...verified],
      round,
      ...addressProbeMetadata(
        input.sticky,
        input.reviewedShaOf,
        input.backlogOf,
        input.winddownOf,
      ),
    }),
  );
  return 0;
}
