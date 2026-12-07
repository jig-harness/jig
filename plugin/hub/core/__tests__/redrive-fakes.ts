/** The redrive suites' unit context and fake GitHub delivery log. */
import { ok } from "../../../shared/outcome.ts";
import {
  type FailureClass,
  outboundFailure,
} from "../../../shared/outbound/failure.ts";
import { isoFromMs } from "../../../shared/time.ts";
import type {
  OutboundAnswer,
  OutboundOutcome,
  OutboundRequest,
} from "../outbound.ts";
import type { UnitContext } from "../unit.ts";

export function context(): UnitContext {
  return {
    unit: "job:redrive",
    signal: new AbortController().signal,
    deadlineAt: Number.MAX_SAFE_INTEGER,
  };
}

/** A delivery log entry, as GitHub lists one. */
export function entry(
  id: number,
  guid: string,
  status: string,
  at: number,
  redelivery = false,
) {
  return {
    id,
    guid,
    delivered_at: isoFromMs(at),
    redelivery,
    status,
    status_code: status === "OK" ? 202 : 429,
    event: "push",
  };
}

/** The App's delivery log as pages (or the class a page fails as), and what each redelivery request does: nothing, or fail as a class. */
export function fakeGithub(
  pages: Record<
    string,
    { entries: unknown; next: string | null } | { fails: FailureClass }
  >,
  onRedeliver: (id: string) => Promise<FailureClass | undefined> = async () =>
    undefined,
) {
  const asked: OutboundRequest[] = [];
  return {
    asked,
    posts: () =>
      asked
        .filter((request) => request.method === "POST")
        .map((request) => request.path),
    call: async (
      _context: UnitContext,
      request: OutboundRequest,
    ): Promise<OutboundOutcome<OutboundAnswer>> => {
      asked.push(request);
      if (request.method === "POST") {
        const id = /deliveries\/(\d+)\/attempts/.exec(request.path)?.[1] ?? "";
        const failure = await onRedeliver(id);
        if (failure !== undefined)
          return {
            ok: false,
            failure: outboundFailure(failure, `GitHub refused ${id}`),
          };
        return ok({ status: 202, body: {}, notModified: false });
      }
      const page = pages[request.path] ?? { entries: [], next: null };
      if ("fails" in page)
        return {
          ok: false,
          failure: outboundFailure(page.fails, `GitHub failed ${request.path}`),
        };
      return ok({
        status: 200,
        body: page.entries,
        notModified: false,
        next: page.next,
      });
    },
  };
}
