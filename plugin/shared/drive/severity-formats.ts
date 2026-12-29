/**
 * Reading a review finding's severity from the comment that raised it.
 *
 * Every automated reviewer writes severity its own way: a bold word after a
 * coloured circle, a priority badge image (Markdown or HTML), one field of a
 * pipe-delimited header. A SEVERITY FORMAT says how one reviewer writes it:
 * the reviewer's login, the shape of the field, and how the reviewer's own
 * words map onto Jig's severities (`blocker`, `high`, `medium`, `low`).
 *
 * The invariant: a format is read only from comments its own login posted.
 * A shape check narrows what counts as a severity field, but cannot close
 * the decoy class, because ordinary prose produces every one of these shapes
 * by coincidence (`**Expected** | **Critical** | **Actual**` in a bug
 * report). Authorship closes it.
 *
 * A comment no format reads is `unknown`. That is the safe failure where
 * severity is listed in `fail_open.inert_when_unknown` (`review-triage.yaml`):
 * the decline ladder stays inert for the finding instead of declining work on
 * a severity nobody wrote. Where it is not listed, the severity clause
 * abstains and the ladder's other clauses decide.
 *
 * The formats in force, in the order they are tried for a login:
 *
 *   1. the repository's own, from `review.severity_formats`;
 *   2. the built-in ones (`BUILTIN_FORMATS`), each checked against the
 *      reviewer's real comments before it was added;
 *   3. Jig's own finding format (the `bold-token` shape with Jig's words),
 *      for the repository's configured reviewer: its app
 *      (`review.reviewer_app`), else the logins in `review.bots`.
 */
import { reviewBots, reviewerApp, reviewSeverityFormats } from "./overlay.ts";
import { configSource } from "../consumer.ts";
import {
  BUILTIN_FORMATS,
  jigFormats,
  type JigSeverity,
  jigSeverityOf,
  normalizeLogin,
  parseSeverityFormats,
  type SeverityFormat,
  severityIn,
} from "../review-summary/severity.ts";

export {
  BUILTIN_FORMATS,
  headerOf,
  jigFormats,
  jigSeverityOf,
  normalizeLogin,
  parseSeverityFormats,
  SEVERITY_FIELD,
  type SeverityFormat,
} from "../review-summary/severity.ts";

/** The configured reviewer's logins: its app, else `review.bots`. */
function configuredReviewerLogins(): string[] {
  const app = reviewerApp();
  return app !== "" ? [app] : reviewBots();
}

/** The repository's own formats, then the built-in ones. */
function declaredFormats(): SeverityFormat[] {
  return [
    ...parseSeverityFormats(
      reviewSeverityFormats(),
      configSource("review.severity_formats"),
    ),
    ...BUILTIN_FORMATS,
  ];
}

/** The formats in force in this repository, in the order they are tried. */
function severityFormats(): SeverityFormat[] {
  return [...declaredFormats(), ...jigFormats(configuredReviewerLogins())];
}

/**
 * Does a format known to be `login`'s read its severities? By default the
 * repository's own formats and the built-in ones. Not Jig's format: it is
 * assumed for the configured reviewer, whether `review.reviewer_app` or a
 * `review.bots` login, and naming a reviewer says where review evidence
 * comes from, not how its findings are written.
 */
export function hasSeverityFormat(
  login: string,
  formats: readonly SeverityFormat[] = declaredFormats(),
): boolean {
  const author = normalizeLogin(login);
  return (
    author !== "" && formats.some((f) => normalizeLogin(f.login) === author)
  );
}

/**
 * The severity of the finding `text` raised, read with the formats belonging
 * to `authorLogin` (the raising comment's own login; `null` when GitHub
 * reported none, which reads `unknown`). The first format that reads a
 * severity wins; none → `unknown`.
 */
export function severityOf(
  text: string,
  authorLogin: string | null | undefined,
  formats: readonly SeverityFormat[] = severityFormats(),
): JigSeverity | "unknown" {
  return severityIn(text, authorLogin, formats);
}

/**
 * The severity of a bullet in the reviewer's summary (sticky) comment, posted
 * by `stickyAuthor`. The sticky is found by that login, so Jig's own format
 * always applies to it, after the formats the author has in force here (the
 * repository's, the built-in ones). With no author, Jig's format alone.
 */
export function stickySeverityOf(
  text: string,
  stickyAuthor: string | null | undefined,
): JigSeverity | "unknown" {
  if (stickyAuthor == null || normalizeLogin(stickyAuthor) === "") {
    return jigSeverityOf(text);
  }
  return severityOf(text, stickyAuthor, [
    ...severityFormats(),
    ...jigFormats([stickyAuthor]),
  ]);
}
