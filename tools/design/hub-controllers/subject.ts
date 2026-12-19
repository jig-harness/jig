/**
 * The subject the independent contract cases run against: the stand-in's four
 * handlers (epoch, claim, consume and hold) mounted through the test-only
 * skeleton, so a retired legacy route is answered `not-found` because nothing
 * is registered there. The skeleton here routes by the registry and checks
 * that a reply's kind is declared and that its status goes with it (see
 * ./codec.ts), not its fields, so the judge sees a faulty field as the
 * handler wrote it. A stand-in route that cannot be mounted throws: its cases
 * would otherwise read as refusals.
 */
import type { Fault } from "../hub-contract/cases.ts";
import {
  type ContractSubject,
  type Invocation,
  standInHandlers,
} from "../hub-contract/stand-in.ts";
import { registryCodec, SkeletonDefect } from "./codec.ts";
import { failureCatalog, refusalIssues } from "./failures.ts";
import { fixtureHandler, Skeleton } from "./skeleton.ts";
import {
  hubEndpoints,
  methodAndPath,
  readSignatures,
  type Signature,
} from "./signatures.ts";

/** Where the retired legacy routes were served, and where a route the registry does not list is asked. */
const LEGACY_LISTENER = "host";

const listenerOf = (signatures: readonly Signature[], route: string): string =>
  signatures.flatMap(hubEndpoints).find((e) => e.route === route)?.listener ??
  LEGACY_LISTENER;

function mountStandIn(
  skeleton: Skeleton,
  signatures: readonly Signature[],
  faults: readonly Fault[],
): void {
  for (const [route, run] of Object.entries(standInHandlers(faults))) {
    const signature = signatures.find((s) =>
      hubEndpoints(s).some((e) => e.route === route),
    );
    if (!signature)
      throw new SkeletonDefect(`no registry signature serves ${route}`);
    const mounting = skeleton.mount(
      signature.key,
      fixtureHandler((call) => {
        const { status, reply, state, effects } = run({
          route,
          clockMs: call.clockMs,
          state: call.state,
          caller: call.caller,
          body: call.message,
        } satisfies Invocation);
        return { status, reply, state, effects };
      }),
    );
    if (mounting.status !== "mounted")
      throw new SkeletonDefect(
        `the stand-in's ${route} was ${mounting.status}: ${mounting.reason}`,
      );
  }
}

/** The case subject for the tree at `root`, as a maker of subjects with chosen faults. */
export function caseSubject(
  root: string,
): (faults: readonly Fault[]) => ContractSubject {
  const { signatures, issues } = readSignatures(root);
  const failures = failureCatalog(root);
  const wrong = [...issues, ...refusalIssues(failures)];
  if (wrong.length > 0) throw new SkeletonDefect(wrong.join("\n"));
  const codec = registryCodec(signatures);
  return (faults) => {
    const skeleton = new Skeleton("test", signatures, codec, failures);
    mountStandIn(skeleton, signatures, faults);
    return {
      name: `skeleton(${faults.join(",")})`,
      invoke(invocation) {
        const { method, path } = methodAndPath(invocation.route);
        const response = skeleton.handle(
          {
            method,
            path,
            listener: listenerOf(signatures, invocation.route),
            direction: "client-to-hub",
            body: JSON.stringify(invocation.body),
          },
          {
            caller: invocation.caller,
            clockMs: invocation.clockMs,
            state: invocation.state,
            peer: { versions: [1] },
          },
        );
        return {
          status: response.status,
          reply: response.reply,
          state: response.state,
          effects: [...response.effects],
        };
      },
    };
  };
}
