// Scope: the provider a runner sends a repository's code to, by the names that
// `dispatch.allowed_providers` uses.
import type { DispatchProvider } from "@jig/protocol/contract";
import {
  gatewayProvider,
  isOpencodeGoPath,
  runnerProvider,
} from "./account-budgets.ts";
import type { Runner } from "./config.ts";

/** API hosts that an account budget reports as `other`. */
const API_HOSTS = new Map<string, DispatchProvider>([
  ["api.anthropic.com", "anthropic"],
  ["api.openai.com", "openai"],
  ["generativelanguage.googleapis.com", "gemini"],
  ["openrouter.ai", "openrouter"],
]);

/** The provider at an address; `other` when the address is not a known one. */
function addressProvider(baseUrl: string): DispatchProvider {
  const { hostname } = new URL(baseUrl);
  const gateway = gatewayProvider(baseUrl);
  if (gateway === "opencode")
    return isOpencodeGoPath(baseUrl) ? "opencode-go" : "opencode";
  return gateway === "other" ? (API_HOSTS.get(hostname) ?? "other") : gateway;
}

/** An account's `opencode` or `other` covers several providers, so the
 * runner's address decides between them. */
export function dispatchProvider(runner: Runner): DispatchProvider {
  const reported = runnerProvider(runner);
  if (!runner.baseUrl || (reported !== "opencode" && reported !== "other"))
    return reported;
  const reached = addressProvider(runner.baseUrl);
  return reached === "other" ? reported : reached;
}
