// Scope: what the Antigravity harness tests share: the files and envelope of
// a review response, and a name the stand-in client knows.
/** A file in the runner's directory that makes its next `login --status` hang. */
export const SLOW_ONCE = "slow-once";
export const THREAD = { threadId: "t1", threadRevision: 2 };

export function reviewFiles(patch?: string): Record<string, string> {
  const artifacts = [
    {
      artifactId: "replies",
      kind: "review-reply",
      relativePath: "replies.json",
    },
    ...(patch !== undefined
      ? [{ artifactId: "p", kind: "patch", relativePath: "p.patch" }]
      : []),
  ];
  return {
    "replies.json": JSON.stringify({
      replies: [{ ...THREAD, body: "Addressed the finding." }],
    }),
    ...(patch === undefined ? {} : { "p.patch": patch }),
    "jig-result.json": JSON.stringify({
      schema: "jig-worker-result/v1",
      summary: "Review response complete.",
      artifacts,
      threadOutcomes: [
        { ...THREAD, disposition: patch === undefined ? "replied" : "fixed" },
      ],
      summaryOutcomes: [],
    }),
  };
}

export const SUCCESS_STDOUT = JSON.stringify({
  conversation_id: "c-agy-1",
  status: "SUCCESS",
  response: "Order complete.",
  duration_seconds: 1.4,
  num_turns: 1,
  usage: {
    input_tokens: 420,
    output_tokens: 85,
    thinking_tokens: 30,
    cache_read_tokens: 120,
    total_tokens: 505,
  },
});
