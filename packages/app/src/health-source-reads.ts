// Scope: the reads of each source on Relay's Health page: whether they work, how
// old they are, and how long deliveries took to have an effect.
import type { ViewerHealthSummary } from "@jig/protocol/contract";
import { h } from "./dom.ts";
import { age, duration, reported } from "./health-model.ts";
import { icon } from "./icons.ts";

type Entry = NonNullable<ViewerHealthSummary["sourceReads"]>[number];

const LABELS: Record<Entry["state"], string> = {
  ok: "Reads work",
  waiting: "Not read yet",
  failing: "Reads fail",
  refused: "Key refused",
};

const NAMES: Readonly<Record<string, string>> = {
  github: "GitHub",
  linear: "Linear",
  jira: "Jira",
};

/** The Hub's name for a tracker's items that go to no repository. */
const UNMAPPED = "no-repository";

/** The Hub's name for the sign-ins that its machine keeps for a tracker. They
 * read nothing themselves, and a person signs in again instead of replacing a
 * key. */
const isSignIn = ({ name }: Entry) => name === "sign-in";

/** The Hub's name for a project that waits for the operator. Its reads are no
 * fault, so nothing is said of them. */
const isStopped = ({ name }: Entry) => name.startsWith("stopped-project ");

const needsPerson = (entry: Entry) => isSignIn(entry) || isStopped(entry);

const isBroken = ({ state }: Entry) =>
  state === "failing" || state === "refused";

/** One line for each tracker that refuses the key, one for its sign-ins and one
 * for each stopped project: what to do differs. GitHub's refused tokens are told with their owner. */
export function refusedSourceAlerts(
  health: ViewerHealthSummary,
  live: boolean,
): string[] {
  const refused = (health.sourceReads ?? []).filter(
    ({ source, state }) => source !== "github" && state === "refused",
  );
  return [
    ...new Map(
      refused.map((entry) => [
        `${entry.source} ${isStopped(entry) ? entry.name : isSignIn(entry)}`,
        entry,
      ]),
    ).values(),
  ].map(
    ({ source, reason }) =>
      `${live ? "" : "At the last report: "}${reason ?? `${NAMES[source] ?? source} refuses the key Jig reads it with.`}`,
  );
}

const deliveryText = ({
  count,
  averageMs,
  slowestMs,
}: NonNullable<Entry["deliveries"]>) =>
  `${reported(count)} ${count === 1 ? "delivery" : "deliveries"} in the last hour took effect after ${duration(averageMs)} on average, ${duration(slowestMs)} at most.`;

export function sourceReadFacts(
  health: ViewerHealthSummary,
  now: number,
  live: boolean,
): HTMLElement[] {
  const reads = health.sourceReads;
  if (!reads?.length) return [];
  const broken = reads.filter(isBroken).length;
  return [
    h(
      "section",
      "health-card health-fact",
      h("h3", "", icon(broken ? "warning" : "health", 17), "Source reads"),
      h(
        "p",
        "muted",
        `Sources whose reads do not work${live ? "" : " at the last report"}`,
      ),
      h(
        "strong",
        `health-figure${broken ? " checking-text" : ""}`,
        reported(broken),
      ),
      h(
        "ul",
        "health-list",
        ...reads.map((entry) =>
          h(
            "li",
            "",
            `${NAMES[entry.source] ?? entry.source} · `,
            entry.name === UNMAPPED
              ? "issues of no repository"
              : h("span", "mono", entry.name),
            ` · ${needsPerson(entry) ? "Needs a person" : LABELS[entry.state]}`,
            needsPerson(entry)
              ? false
              : h(
                  "p",
                  isBroken(entry) ? "checking-text" : "muted",
                  entry.readAtMs === null
                    ? "Never read whole"
                    : `Last read whole ${age(entry.readAtMs, now)} ago`,
                ),
            entry.reason ? h("p", "checking-text", entry.reason) : false,
            entry.deliveries
              ? h("p", "muted", deliveryText(entry.deliveries))
              : false,
          ),
        ),
      ),
    ),
  ];
}
