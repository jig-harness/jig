// The closed words and limits of topics. They import nothing, so the scripts
// that generate the contract can read them.
export const TOPIC_VALUES = {
  topicStates: ["active", "archived", "frozen", "deleted"],
  chatModes: ["off", "notice", "full"],
  roles: ["owner", "may-lead", "member", "asked"],
  askKinds: ["decision", "task"],
  askStates: [
    "open",
    "answered",
    "checking",
    "done",
    "replaced",
    "withdrawn",
    "expired",
  ],
  policies: ["ordinary", "protected"],
  devices: ["phone", "computer", "unstated"],
  linkKinds: ["blocks", "replaces", "affects"],
  answerMethods: ["browser", "chat", "reported", "machine"],
} as const;
export const MAX_ASK_BATCH = 5;
export const MAX_QUESTION_BYTES = 8_192;
