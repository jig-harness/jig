// Scope: what an isolated Codex may ask its model's service for. The service
// also works for whoever asks: it searches the web and fetches an address it
// is given. Either would be a way out for anything the agent starts, so a
// request may name only tools the agent runs itself, and hold what it shows.
import { swallow } from "../../../plugin/shared/errors.ts";

/** The tools whose calls come back to the agent. Any other is the service's own. */
const RUN_BY_THE_AGENT: readonly unknown[] = [
  "custom",
  "function",
  "namespace",
];
/** Where a request may name an address for the service to fetch. */
const FETCHED = ["file_url", "image_url"];

const isRunByTheAgent = (tool: unknown): boolean =>
  RUN_BY_THE_AGENT.includes((tool as { type?: unknown } | null)?.type);

/** Whether `value`, found under `name`, has the service run or fetch something. */
const leadsOut = (name: string, value: unknown): boolean =>
  (name === "tools" && Array.isArray(value) && !value.every(isRunByTheAgent)) ||
  (FETCHED.includes(name) &&
    (typeof value !== "string"
      ? isAddress(value)
      : !value.startsWith("data:")));

/** An address in an object of its own, where a tool's schema only describes one. */
const isAddress = (value: unknown): boolean =>
  typeof (value as { url?: unknown } | null)?.url === "string";

/**
 * The request to pass on, or undefined for one that is not passed on. It is
 * written anew, so that the service reads exactly what was looked at here.
 */
export function passable(body: string): string | undefined {
  try {
    const request: unknown = JSON.parse(body);
    const left = [request];
    for (let next = left.pop(); next !== undefined; next = left.pop()) {
      if (typeof next !== "object" || next === null) continue;
      for (const [name, value] of Object.entries(next)) {
        if (leadsOut(name, value)) return undefined;
        if (typeof value === "object" && value !== null) left.push(value);
      }
    }
    return JSON.stringify(request);
  } catch (error) {
    swallow(error, "what cannot be read as JSON is not passed on");
    return undefined;
  }
}
