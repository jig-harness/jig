// Scope: what the Antigravity harness tests share: the files and envelope of
// a good read-only review, and a name the stand-in client knows.
/** A file in the runner's directory that makes its next `login --status` hang. */
export const SLOW_ONCE = "slow-once";
export const THREAD = { threadId: "t1", threadRevision: 2 };

export function reviewFiles(withPatch = false): Record<string, string> {
  const artifacts = [
    {
      artifactId: "replies",
      kind: "review-reply",
      relativePath: "replies.json",
    },
    ...(withPatch
      ? [{ artifactId: "p", kind: "patch", relativePath: "p.patch" }]
      : []),
  ];
  return {
    "replies.json": JSON.stringify({
      replies: [{ ...THREAD, body: "Verified read-only finding." }],
    }),
    ...(withPatch ? { "p.patch": "diff --git a/a b/a\n" } : {}),
    "jig-result.json": JSON.stringify({
      schema: "jig-worker-result/v1",
      summary: "Bounded read-only review complete.",
      artifacts,
      threadOutcomes: [{ ...THREAD, disposition: "replied" }],
      summaryOutcomes: [],
    }),
  };
}

export const SUCCESS_STDOUT = JSON.stringify({
  conversation_id: "c-agy-1",
  status: "SUCCESS",
  response: "Bounded read-only review complete.",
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
