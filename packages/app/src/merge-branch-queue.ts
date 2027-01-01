import type { MergeControl } from "@jig/protocol/contract";
import { h } from "./dom.ts";
import { relayHref } from "./routes.ts";

const stageWords = {
  waiting: "Waiting",
  checking: "Checking",
  sending: "Sending",
  verifying: "Checking GitHub",
  "needs-person": "Needs a person",
};

export function mergeBranchQueue(
  item?: MergeControl,
  at = (workId: string) => relayHref("merge", workId),
): HTMLElement[] {
  const queue = item?.baseQueue;
  if (!item?.baseRef || !queue || (queue.entries.length < 2 && !queue.more))
    return [];
  const list = h("ol", "");
  for (const { workId, prNumber, title, stage } of queue.entries) {
    const link = h("a", "", title ? `#${prNumber} ${title}` : `#${prNumber}`);
    link.href = at(workId);
    if (prNumber === item.prNumber) link.setAttribute("aria-current", "true");
    list.append(h("li", "", link, ` · ${stageWords[stage]}`));
  }
  return [
    h(
      "section",
      "merge-branch-queue",
      h("h3", "", `One at a time into ${item.baseRef}`),
      h("p", "", "Jig skips requests that aren’t ready."),
      list,
      ...(queue.more ? [h("p", "", "More requests are waiting.")] : []),
    ),
  ];
}
