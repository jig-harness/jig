import type { ViewerHealthSummary } from "@jig/protocol/contract";
import { h } from "./dom.ts";
import { utcText } from "./wall-time.ts";

type Row = NonNullable<
  ViewerHealthSummary["webhookRefusals"]
>["groups"][number];

const eventText = (event: string) =>
  event === "unknown" || event === "other" ? `${event} event` : event;

const SENDER: Record<Row["source"], string> = {
  github: "GitHub",
  linear: "Linear",
  unknown: "Unknown sender",
};

const CHECK: Record<Row["check"], string> = {
  http: "not a valid HTTP request",
  route: "no such webhook address",
  size: "body too large",
  signature: "signature did not match",
  body: "body is not a JSON object",
  shape: "event lacks the IDs it needs",
  scope: "source not served here",
  busy: "busy, sender asked to retry",
  deadline: "answered too late",
  "sender-left": "sender gave up before the answer",
  other: "refused",
};

/** The webhook deliveries the hub refused in the last hour, for a viewer who
 * sees every repository. The hub sends none for anyone else. */
export function webhookRefusalFacts(
  health: ViewerHealthSummary,
): HTMLElement[] {
  const refusals = health.webhookRefusals;
  if (!refusals?.groups.length) return [];
  const { total, groups } = refusals;
  const shown = groups.reduce((sum, { count }) => sum + count, 0);
  return [
    h(
      "article",
      "health-fact",
      h("h3", "", `Refused webhooks in the last hour: ${total}`),
      ...(shown < total
        ? [h("p", "muted", `The largest groups, ${shown} of ${total}.`)]
        : []),
      h(
        "ul",
        "health-list",
        ...groups.map(({ source, event, check, status, count, lastAtMs }) =>
          h(
            "li",
            "",
            `${SENDER[source]} · ${eventText(event)}`,
            h("p", "", `${count} × ${CHECK[check]} (${status})`),
            h("p", "muted", "Last ", h("time", "", utcText(lastAtMs))),
          ),
        ),
      ),
    ),
  ];
}
