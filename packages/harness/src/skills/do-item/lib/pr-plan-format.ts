import type { OpenPlan } from "../pr-plan.ts";
import { uncountedNote } from "../../../../../../plugin/shared/drive/change-size.ts";
import { formatPrBodyLines } from "./pr-instructions.ts";

/** Stands for the URL `gh pr create` prints for the new pull request. */
export const PR_PLACEHOLDER = "<PR URL>";

/** The title line of the plan. */
function titleLine(title: OpenPlan["title"]): string {
  const what =
    title.format === "conventional"
      ? "Conventional Commits, type(scope): summary"
      : title.format === "pattern"
        ? (title.rendered ?? title.pattern ?? "a title pattern")
        : "free-form";
  return `title:       ${what} (${title.source})`;
}

/** One argument as POSIX shell text, so a printed command runs as planned. */
export function shellQuote(arg: string): string {
  if (arg === PR_PLACEHOLDER || /^[\w@%+=:,./-]+$/.test(arg)) return arg;
  return `'${arg.replaceAll("'", `'\\''`)}'`;
}

/** Each added label and reviewer with where it came from. */
function signalLines(signals: OpenPlan["signals"]): string[] {
  return [
    ...signals.labels.map((l) => `label:       ${l.value} (${l.from})`),
    ...signals.reviewers.map((r) => `reviewer:    ${r.value} (${r.from})`),
  ];
}

/** The plan as the lines a person or agent reads. */
export function formatOpenPlan(plan: OpenPlan): string {
  const lines: string[] = [];
  const stack =
    plan.stack.on === null
      ? `not stacked (pull_requests.stacking: ${plan.stack.mode})`
      : `layer ${plan.stack.depth} of a ${plan.stack.mode} stack on ${plan.stack.on.branch} (#${plan.stack.on.pr})${plan.stack.maxDepth === null ? "" : `, at most ${plan.stack.maxDepth}`}`;
  lines.push(
    `base:        ${plan.base} (${plan.base === plan.trunk ? "" : `lands on ${plan.trunk}, `}${plan.baseSource})`,
  );
  lines.push(`stack:       ${stack}`);
  lines.push(`remote:      ${plan.remote}`);
  lines.push(`open as:     ${plan.openAs.value} (${plan.openAs.source})`);
  lines.push(
    `create:      gh pr create ${plan.createArgs.map(shellQuote).join(" ")} --title <title> --body-file <body>`,
  );
  for (const cmd of plan.afterCreate)
    lines.push(`then:        ${cmd.map(shellQuote).join(" ")}`);
  lines.push(titleLine(plan.title));
  lines.push(...formatPrBodyLines(plan.body));
  lines.push(
    `size:        ${plan.size.changedLines} changed lines${plan.size.budget === null ? "" : ` of ${plan.size.budget}`}${plan.size.acceptedReason === null ? "" : ` (over budget, accepted ${plan.size.acceptedClass ?? "without a class"}: ${plan.size.acceptedReason})`}${uncountedNote(plan.size.uncounted)}`,
  );
  lines.push(...signalLines(plan.signals));
  if (plan.codeowners !== null)
    lines.push(
      `codeowners:  ${plan.codeowners} (GitHub requests the reviewers)`,
    );
  for (const w of plan.warnings) lines.push(`warning:     ${w}`);
  return lines.join("\n");
}
