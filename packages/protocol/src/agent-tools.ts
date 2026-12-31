// Scope: the agent tools that Jig starts and the platforms it runs them on, by
// name. The harness says of each how to start and fetch it. The Hub keeps no
// other name that a host sends, because a host chooses its words freely.

const TOOLS = {
  "claude-code": true,
  codex: true,
  antigravity: true,
  opencode: true,
} as const;
export type ToolId = keyof typeof TOOLS;
export const TOOL_IDS = Object.keys(TOOLS) as readonly ToolId[];

export const PLATFORMS = [
  "linux-x64",
  "linux-arm64",
  "darwin-x64",
  "darwin-arm64",
] as const;
export type Platform = (typeof PLATFORMS)[number];
