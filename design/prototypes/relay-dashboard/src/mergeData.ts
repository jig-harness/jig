import type { WorkItem } from "./shared";

type Sample = Pick<
  WorkItem,
  | "issue"
  | "pr"
  | "revision"
  | "repo"
  | "host"
  | "title"
  | "priority"
  | "plus"
  | "minus"
  | "areas"
  | "high"
  | "comments"
> &
  Partial<Pick<WorkItem, "fails" | "duration">>;
function item(sample: Sample): WorkItem {
  const { issue, pr, comments } = sample;
  return {
    ...sample,
    issueUrl: `#issue/${issue}`,
    prUrl: `#pr/${pr}`,
    state: "Ready to merge",
    threads: comments.map((c, i) =>
      i === comments.length - 1 ? 0 : Math.ceil(c / 2),
    ),
    conflicts: [],
    fails: sample.fails ?? [],
    duration: sample.duration ?? [90, 0, 45, 0],
    reason: "Checks and review passed.",
    wait: 0,
  };
}

export const ready: WorkItem[] = [
  item({
    issue: 83,
    pr: 201,
    repo: "core",
    host: "Cedar",
    title:
      "Migrate project permissions without dropping custom roles or changing inherited access for existing team members",
    revision: "b3af109",
    priority: "Urgent",
    areas: ["Access control", "API schema", "Storage", "Tests"],
    high: ["Access control", "API schema"],
    plus: 512,
    minus: 134,
    comments: [8, 5, 4, 1, 1, 0],
  }),
  item({
    issue: 87,
    pr: 202,
    repo: "studio",
    host: "Elm",
    title: "Scope team invites",
    revision: "ea60b74",
    priority: "Urgent",
    areas: ["Identity", "Teams", "Tests"],
    high: ["Identity"],
    plus: 105,
    minus: 42,
    comments: [4, 2, 1],
  }),
  item({
    issue: 88,
    pr: 203,
    repo: "core",
    host: "Elm",
    title: "Update access hints",
    revision: "fd12c0f",
    priority: "High",
    areas: ["Access control", "Copy", "Tests"],
    high: ["Access control"],
    plus: 30,
    minus: 9,
    comments: [1, 0],
  }),
  item({
    issue: 42,
    fails: [2],
    duration: [84, 0, 59, 0],
    pr: 168,
    repo: "core",
    host: "Cedar",
    title:
      "Export filtered results as CSV with stable column headers across all supported languages",
    revision: "5ce81a4",
    priority: "Medium",
    areas: ["Contacts", "Export", "Tests"],
    high: [],
    plus: 43,
    minus: 8,
    comments: [3, 2, 1, 0],
  }),
  item({
    issue: 89,
    pr: 204,
    repo: "studio",
    host: "Cedar",
    title: "Refresh welcome copy",
    revision: "77c91e0",
    priority: "Low",
    areas: ["Teams"],
    high: [],
    plus: 12,
    minus: 4,
    comments: [0],
  }),
];

export const holds = [
  { issue: 97, title: "Enable project roles", repo: "core", after: 83 },
  { issue: 98, title: "Audit guest access", repo: "core", after: 83 },
  { issue: 99, title: "Add role templates", repo: "core", after: 83 },
  { issue: 93, title: "Resend team invites", repo: "studio", after: 87 },
  { issue: 94, title: "Expire pending invitations", repo: "studio", after: 87 },
  { issue: 84, title: "Export by team", repo: "core", after: 42 },
  { issue: 86, title: "Add export presets", repo: "core", after: 42 },
];

type FileChange = { name: string; loc: number; areas: string[] };
const file = (name: string, loc: number, ...areas: string[]): FileChange => ({
  name,
  loc,
  areas,
});
type Proof = {
  head: string;
  target: string;
  tests: number;
  minutes: number;
  files: FileChange[] | null;
};
const proofs: Record<number, Proof> = {
  83: {
    head: "b3af109",
    target: "main",
    tests: 36,
    minutes: 12,
    files: [
      file("roles.ts", 286, "Access control", "API schema"),
      file("policy.ts", 126, "Access control"),
      file("store.ts", 78, "Storage"),
      file("roles.test.ts", 156, "Tests"),
    ],
  },
  87: {
    head: "ea60b74",
    target: "main",
    tests: 21,
    minutes: 19,
    files: [
      file("identity.ts", 83, "Identity"),
      file("invite.ts", 22, "Teams"),
      file("invite.test.ts", 42, "Tests"),
    ],
  },
  88: {
    head: "fd12c0f",
    target: "main",
    tests: 11,
    minutes: 5,
    files: [
      file("policy.ts", 10, "Access control"),
      file("hints.ts", 17, "Copy"),
      file("hints.test.ts", 12, "Tests"),
    ],
  },
  42: {
    head: "5ce81a4",
    target: "main",
    tests: 18,
    minutes: 7,
    files: [
      file("contacts.ts", 14, "Contacts"),
      file("csv.ts", 23, "Export"),
      file("export.test.ts", 14, "Tests"),
    ],
  },
  89: {
    head: "77c91e0",
    target: "main",
    tests: 9,
    minutes: 29,
    files: [file("invite.ts", 16, "Teams")],
  },
};
export function sensitiveLines(files: FileChange[] | null, high: string[]) {
  return (
    files?.reduce(
      (sum, f) => sum + (f.areas.some((a) => high.includes(a)) ? f.loc : 0),
      0,
    ) ?? null
  );
}
// Real data comes from a scoped readiness snapshot. Never infer readiness from the rank.
export function candidates(items: WorkItem[]) {
  return items.flatMap((item) => {
    const proof = proofs[item.issue];
    if (
      !item.pr ||
      !proof ||
      item.state !== "Ready to merge" ||
      item.revision !== proof.head
    )
      return [];
    return [
      {
        ...item,
        ...proof,
        sensitive: sensitiveLines(proof.files, item.high),
        churn: item.plus + item.minus,
        blocked: holds.filter(
          (h) => h.after === item.issue && h.repo === item.repo,
        ),
      },
    ];
  });
}
export type Candidate = ReturnType<typeof candidates>[number];
const priorities = {
  Urgent: 4,
  High: 3,
  Medium: 2,
  Low: 1,
  Unset: 0,
  Unknown: -1,
};
export function rank(a: Candidate, b: Candidate) {
  return (
    priorities[b.priority] - priorities[a.priority] ||
    b.blocked.length - a.blocked.length ||
    (b.sensitive ?? -1) - (a.sensitive ?? -1) ||
    b.churn - a.churn ||
    b.minutes - a.minutes ||
    a.repo.localeCompare(b.repo) ||
    a.issue - b.issue
  );
}
export function assess(pick: Candidate, rows: Candidate[]) {
  const sameTarget = (r: Candidate) =>
    r.repo === pick.repo && r.target === pick.target;
  const recheck = rows.filter((r) => r.issue !== pick.issue && sameTarget(r));
  return {
    blocked: pick.blocked,
    recheck,
    stillReady: rows.filter((r) => !sameTarget(r)),
    overlaps: recheck.filter((r) =>
      r.files?.some((f) => pick.files?.some((g) => g.name === f.name)),
    ),
  };
}
export const reordered = (order: number[], first: number) => [
  first,
  ...order.filter((id) => id !== first),
];
