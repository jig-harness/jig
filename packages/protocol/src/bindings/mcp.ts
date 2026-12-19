// Scope: the mcp audience binding as a reader imports it: its generated
// routes and the runtime that writes and reads them, nothing else.
export * from "../../generated/contract/bindings/mcp.ts";
export { mcpTools } from "../../generated/contract/bindings/mcp-tools.ts";
export * from "../contract/binding-runtime.ts";
