/** The decision record a severe finding is parked with. */
export const parkedDecision = (parkClass: string) => ({
  schema: "parked-decision/v1",
  class: parkClass,
  call: {
    id: "a",
    question: "What should happen to the finding?",
    options: [
      {
        id: "decline",
        name: "Decline it",
        summary: "Leave the finding unfixed.",
        pay: ["The finding remains."],
      },
      {
        id: "fix",
        name: "Fix it",
        summary: "Repair this finding.",
        pay: ["Another review round."],
      },
      {
        id: "defer",
        name: "Defer it",
        summary: "Track it separately.",
        pay: ["It waits in the backlog."],
      },
    ],
    recommended: "fix",
    why: "The finding is severe and should be repaired.",
  },
  steps: ["Read the finding and answer the question."],
  alreadyDone: "The driver left the finding open.",
});
