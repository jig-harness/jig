/**
 * The host protocol's latency and coded failures per call
 * ([design/control-plane.md § Observability](../../../design/control-plane.md#observability)):
 * each host call's time from its arrival to its answer
 * (`hub_host_call_ms`), and each answer that refused or failed it by its
 * code (`hub_host_call_failures`). A held `changes` call is timed too, and
 * labelled with its call, so the threshold on ordinary calls leaves it out.
 */
import { attempt } from "../../shared/outcome.ts";
import { asObject } from "./host-wire.ts";
import type { HubPorts } from "./ports.ts";
import { METRIC } from "./signals.ts";
import type { HubResponse, RequestHandler } from "./serving.ts";

type ObservedPorts = Pick<HubPorts, "observability" | "clock">;

/** The code an answer carries in its body's `error`, when it refused the call. */
function answerCode(response: HubResponse): string | null {
  if (response.status < 400) return null;
  const parsed = attempt("invalid", "", (): unknown =>
    JSON.parse(response.body),
  );
  const error = parsed.ok ? asObject(asObject(parsed.value)?.error) : null;
  return typeof error?.code === "string"
    ? error.code
    : `status-${response.status}`;
}

/** `routes` with each call's latency and failures counted. */
export function observedHostRoutes(
  ports: ObservedPorts,
  routes: ReadonlyMap<string, RequestHandler>,
): ReadonlyMap<string, RequestHandler> {
  return new Map(
    [...routes].map(([call, handler]): [string, RequestHandler] => [
      call,
      async (context, request) => {
        const answer = await handler(context, request);
        const at = ports.clock.now();
        ports.observability.metric(context, {
          name: METRIC.hostCallMs,
          value: Math.max(0, at - request.receivedAt),
          at,
          labels: { call },
        });
        const code = answer.ok ? answerCode(answer.value) : answer.failure.code;
        if (code !== null)
          ports.observability.metric(context, {
            name: METRIC.hostCallFailures,
            value: 1,
            at,
            labels: { call, code },
          });
        return answer;
      },
    ]),
  );
}
