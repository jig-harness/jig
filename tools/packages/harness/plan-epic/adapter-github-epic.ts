/** An epic in the in-memory GitHub repository, and a plan that changes everything a plan can change. */
import { GitHubRepo, repoIssue } from "./adapter-github-fixtures.ts";
import { plan } from "./fixtures.ts";

/** Epic #1 with children #2 (large), #3, #4; #5 canceled and #9 open outside it. */
export function repository(): GitHubRepo {
  const repo = new GitHubRepo([
    repoIssue(1, {
      title: "Epic",
      labels: ["epic", "priority: high"],
      body: "## Outcome\n\n- ship it",
    }),
    repoIssue(2, { parent: 1, labels: ["large", "priority: medium"] }),
    repoIssue(3, { parent: 1, labels: ["small", "priority: medium"] }),
    repoIssue(4, { parent: 1, labels: ["small", "priority: medium"] }),
    repoIssue(5, {
      parent: 1,
      labels: ["small"],
      open: false,
      reason: "NOT_PLANNED",
    }),
    repoIssue(9, { labels: ["medium", "priority: low"] }),
  ]);
  // #3 waits on #5 (canceled, stale), on #9 (outside the epic), and #2 waits on #3.
  repo.get(3).blockedBy.push(5, 9);
  repo.get(2).blockedBy.push(3);
  repo.rewriteMarkdown = (text) => text.replace(/^- /gm, "* ");
  return repo;
}

/** #2 before #3 (reversing the live blocker), #9 kept as an outside blocker, #4 a duplicate of #2. */
export const thePlan = plan({
  epic: "#1",
  edges: [
    { from: "#2", to: "#3", kind: "dependency", reason: "needs the API" },
    { from: "#9", to: "#3", kind: "dependency", reason: "shared contract" },
  ],
  lanes: [{ name: "backend", issues: ["#2", "#3"] }],
  closures: [
    { issue: "#4", as: "duplicate", duplicateOf: "#2", reason: "same scope" },
  ],
});
